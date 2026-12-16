//! Permintaan Barang: an employee asks Purchasing for goods.
//!
//! The requests live in Treelogy Finance (another database), where Purchasing
//! turns them into purchase orders and Finance books and pays them. This module
//! is a thin bridge: it takes the employee's identity from the HRIS session
//! (`me`), never from the browser, and calls Finance's internal API over
//! loopback with the shared key `HRIS_SHARED_SECRET`. See the Finance repo's
//! `.scratch/purchasing/spec.md`.
//!
//! ```text
//! GET  /api/purchase-requests              items to choose from + the requests the caller sees
//!                                          (every request with purchase.view_all, own otherwise)
//! POST /api/purchase-requests              file a request
//! POST /api/purchase-requests/{id}/cancel  cancel one still waiting
//! ```

use std::{sync::OnceLock, time::Duration};

use axum::{
    Extension, Json, Router,
    extract::{Path, State},
    http::StatusCode,
    response::Response,
    routing::{get, post},
};
use serde_json::{Value, json};

use crate::{
    compat::{fail, reply, run},
    ops::Op,
    routes::Caller,
    state::AppState,
};

/// Nothing runs in the HRIS database.
pub static OPS: &[Op] = &[];

/// Who is asking, from the HRIS session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    /// Display name.
    pub name: String,
    /// Sign-in email: how Finance knows whose requests these are.
    pub email: String,
    /// Team (farm, factory, office…), shown to Purchasing.
    pub team: String,
    /// Holds `purchase.view_all`: sees every request in the company.
    pub sees_all: bool,
}

/// Permission to use the page: ask Purchasing for goods and cancel one's own requests.
const REQUEST_PERM: &str = "purchase.request";
/// Permission to see every request in the company, not only one's own.
const VIEW_ALL_PERM: &str = "purchase.view_all";

/// Arguments of Finance's `hris.submit_pr`: the request from the browser, with
/// the requester taken from the session.
///
/// # Arguments
///
/// * `me` - The signed-in employee.
/// * `body` - What the browser sent.
///
/// # Returns
///
/// The arguments.
pub fn submit_args(me: &Identity, body: &Value) -> Value {
    let field = |key: &str| body.get(key).cloned().unwrap_or(Value::Null);
    json!({
        "requester": me.name,
        "email": me.email,
        "team": me.team,
        "urgency": field("urgency"),
        "due_date": field("due_date"),
        "note": field("note"),
        "lines": field("lines"),
    })
}

/// Arguments of Finance's `hris.requests` for the signed-in employee: every
/// request for one holding `purchase.view_all`, their own for everyone else.
///
/// # Arguments
///
/// * `me` - The signed-in employee.
///
/// # Returns
///
/// `{ email, all }`.
pub fn requests_args(me: &Identity) -> Value {
    json!({ "email": me.email, "all": me.sees_all })
}

/// The identity from the `me` operation's reply, if they may use the page.
///
/// Access is by permission (owner's decision, 16 Dec 2026): the factory team
/// gets both purchase permissions from its team in `me`, Vanya from the role
/// "Karyawan + Purchasing", Administrator from holding every permission.
///
/// # Arguments
///
/// * `me` - The reply of `me`: `{ name, email, team, permissions }`.
///
/// # Returns
///
/// The identity.
///
/// # Errors
///
/// `purchase_forbidden` without `purchase.request`; `purchase_no_email` when the account has no email.
pub fn identity_from_me(me: &Value) -> Result<Identity, &'static str> {
    let text = |key: &str| me.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
    let holds = |perm: &str| {
        me.get("permissions")
            .and_then(Value::as_array)
            .is_some_and(|all| all.iter().any(|p| p.as_str() == Some(perm)))
    };
    if !holds(REQUEST_PERM) {
        return Err("purchase_forbidden");
    }
    let email = text("email");
    if email.is_empty() {
        return Err("purchase_no_email");
    }
    Ok(Identity {
        name: text("name"),
        email,
        team: text("team"),
        sees_all: holds(VIEW_ALL_PERM),
    })
}

/// Routes of this module.
///
/// # Returns
///
/// A router to merge into the API.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/purchase-requests", get(page).post(submit))
        .route("/api/purchase-requests/{id}/cancel", post(cancel))
}

/// Where Finance's API listens and the key it expects.
struct Finance {
    /// Base URL of Finance's API, without a trailing slash.
    url: String,
    /// The shared key sent as `x-internal-key`.
    key: String,
}

/// Finance's address (`FINANCE_INTERNAL_URL`, default loopback :3500) and key.
///
/// # Returns
///
/// `None` while `HRIS_SHARED_SECRET` is not set.
fn finance() -> Option<Finance> {
    let key = std::env::var("HRIS_SHARED_SECRET").ok().filter(|k| !k.is_empty())?;
    let url = std::env::var("FINANCE_INTERNAL_URL")
        .ok()
        .filter(|u| !u.is_empty())
        .unwrap_or_else(|| "http://127.0.0.1:3500".to_owned());
    Some(Finance {
        url: url.trim_end_matches('/').to_owned(),
        key,
    })
}

/// One HTTP client for every call to Finance.
///
/// # Returns
///
/// The shared client (20 s timeout).
fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .unwrap_or_default()
    })
}

/// The answer when Finance cannot be reached or refuses the key.
///
/// # Returns
///
/// `503 { error: "purchase_finance_offline" }`.
fn offline() -> Response {
    reply(
        StatusCode::SERVICE_UNAVAILABLE,
        json!({ "error": "purchase_finance_offline" }),
    )
}

/// Runs one of Finance's `hris.*` operations.
///
/// # Arguments
///
/// * `op` - Operation name.
/// * `args` - Its arguments.
///
/// # Returns
///
/// Finance's JSON answer.
///
/// # Errors
///
/// A response to send as is: `422 { error: "purchase_rule", message }` for a rule
/// Finance refused, or [`offline`] when it cannot be reached or is not set up.
async fn call(op: &str, args: &Value) -> Result<Value, Response> {
    let Some(finance) = finance() else {
        return Err(offline());
    };
    let sent = client()
        .post(format!("{}/api/internal/{op}", finance.url))
        .header("x-internal-key", &finance.key)
        .json(args)
        .send()
        .await;
    let Ok(response) = sent else {
        tracing::warn!(op, "Finance unreachable");
        return Err(offline());
    };
    let status = response.status();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    if status.is_success() {
        return Ok(body);
    }
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::NOT_FOUND || status.is_server_error() {
        tracing::warn!(op, %status, "Finance refused the internal call");
        return Err(offline());
    }
    // A rule Finance refused: the code, plus Finance's own wording for the details.
    let message = body.get("error").and_then(Value::as_str).unwrap_or_default();
    Err(reply(
        StatusCode::UNPROCESSABLE_ENTITY,
        json!({ "error": "purchase_rule", "message": message }),
    ))
}

/// The signed-in employee, from the `me` operation.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
///
/// # Returns
///
/// Their identity.
///
/// # Errors
///
/// 401 when not signed in; 403 with the code from [`identity_from_me`] when
/// they may not use the page or have no email.
async fn identity(state: &AppState, caller: &Caller) -> Result<Identity, Response> {
    let me = match run(state, caller, "me", &json!({})).await {
        Ok((status, body)) if status.is_success() => body,
        Ok((status, body)) => return Err(reply(status, body)),
        Err(failure) => return Err(fail(failure)),
    };
    identity_from_me(&me).map_err(|code| reply(StatusCode::FORBIDDEN, json!({ "error": code })))
}

/// `GET /api/purchase-requests`: the items to choose from and the requests the
/// caller sees (every request with `purchase.view_all`, see [`requests_args`]).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
///
/// # Returns
///
/// `{ categories, items, requests, scope }`, `scope` being `"all"` or `"mine"`.
async fn page(State(state): State<AppState>, Extension(caller): Extension<Caller>) -> Response {
    let me = match identity(&state, &caller).await {
        Ok(me) => me,
        Err(response) => return response,
    };
    let (no_args, request_query) = (json!({}), requests_args(&me));
    let scope = if me.sees_all { "all" } else { "mine" };
    let (items, requests) = tokio::join!(call("hris.items", &no_args), call("hris.requests", &request_query));
    match (items, requests) {
        (Ok(items), Ok(requests)) => reply(
            StatusCode::OK,
            json!({
                "categories": items.get("categories").cloned().unwrap_or_else(|| json!([])),
                "items": items.get("items").cloned().unwrap_or_else(|| json!([])),
                "requests": requests,
                "scope": scope,
            }),
        ),
        (Err(response), _) | (_, Err(response)) => response,
    }
}

/// `POST /api/purchase-requests`: files a request in the caller's name.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `body` - `{ lines, urgency, due_date, note }`.
///
/// # Returns
///
/// `{ id, doc_no }`, or Finance's message for a refused rule.
async fn submit(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Json(body): Json<Value>,
) -> Response {
    let me = match identity(&state, &caller).await {
        Ok(me) => me,
        Err(response) => return response,
    };
    match call("hris.submit_pr", &submit_args(&me, &body)).await {
        Ok(created) => reply(StatusCode::OK, created),
        Err(response) => response,
    }
}

/// `POST /api/purchase-requests/{id}/cancel`: cancels one of the caller's waiting requests.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `id` - The request.
///
/// # Returns
///
/// `{ ok: true }`, or Finance's message.
async fn cancel(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
) -> Response {
    let me = match identity(&state, &caller).await {
        Ok(me) => me,
        Err(response) => return response,
    };
    match call("hris.cancel_pr", &json!({ "id": id, "email": me.email })).await {
        Ok(_) => reply(StatusCode::OK, json!({ "ok": true })),
        Err(response) => response,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ayu() -> Identity {
        Identity {
            name: "Ayu".into(),
            email: "ayu@treelogy.test".into(),
            team: "factory".into(),
            sees_all: true,
        }
    }

    /// Only those holding `purchase.request` use the page; `purchase.view_all` sees every request.
    #[test]
    fn access_follows_the_permissions() {
        let me = |perms: &[&str]| json!({ "name": "Ayu", "email": "ayu@treelogy.test", "team": "factory", "permissions": perms });
        assert_eq!(identity_from_me(&me(&["dashboard.view"])), Err("purchase_forbidden"));
        assert_eq!(
            identity_from_me(&me(&["purchase.request", "purchase.view_all"])),
            Ok(ayu())
        );
        let own = identity_from_me(&me(&["purchase.request"])).expect("allowed");
        assert!(!own.sees_all);
        let no_email = json!({ "name": "X", "email": "", "permissions": ["purchase.request"] });
        assert_eq!(identity_from_me(&no_email), Err("purchase_no_email"));
    }

    /// Who holds `purchase.view_all` asks Finance for every request; others for their own.
    #[test]
    fn view_all_asks_for_every_request() {
        assert_eq!(
            requests_args(&ayu()),
            json!({ "email": "ayu@treelogy.test", "all": true })
        );
        let own_only = Identity {
            email: "budi@treelogy.test".into(),
            team: "office".into(),
            sees_all: false,
            ..ayu()
        };
        assert_eq!(
            requests_args(&own_only),
            json!({ "email": "budi@treelogy.test", "all": false })
        );
    }

    /// The browser cannot file a request in someone else's name.
    #[test]
    fn the_requester_comes_from_the_session() {
        let body = json!({
            "requester": "Boss", "email": "boss@treelogy.test", "team": "office",
            "urgency": "high", "due_date": "2026-12-20", "note": "Segera",
            "lines": [{ "po_item_id": "x", "qty": 2 }],
        });
        assert_eq!(
            submit_args(&ayu(), &body),
            json!({
                "requester": "Ayu", "email": "ayu@treelogy.test", "team": "factory",
                "urgency": "high", "due_date": "2026-12-20", "note": "Segera",
                "lines": [{ "po_item_id": "x", "qty": 2 }],
            })
        );
    }

    /// Missing fields reach Finance as null, where its rules answer in words.
    #[test]
    fn missing_fields_are_null() {
        let args = submit_args(&ayu(), &json!({}));
        assert_eq!(args["lines"], Value::Null);
        assert_eq!(args["urgency"], Value::Null);
        assert_eq!(args["email"], "ayu@treelogy.test");
    }
}
