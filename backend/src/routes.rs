//! HTTP surface.
//!
//! ```text
//! GET|POST /api/q/{op}      read operation (arguments from the query string or a JSON body)
//! POST     /api/x/{op}      write operation
//! POST     /api/batch       several reads in one request, run concurrently
//! POST     /api/files/{bucket}          upload a file      GET /api/files/{bucket}/{*path}  open one
//! *        /api/<module>/*          ported modules, at the Next.js addresses (see `modules`)
//! POST     /api/auth/login | logout                              GET /api/auth/session
//! GET      /healthz | /readyz
//! ```

use std::{collections::HashMap, time::Duration};

use axum::{
    Extension, Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
};
use bytes::Bytes;
use serde::Deserialize;
use serde_json::{Map, Value};
use tower_http::{compression::CompressionLayer, trace::TraceLayer};

use crate::{
    auth::{ACCESS_COOKIE, REFRESH_COOKIE, Session, Tokens, read_cookie},
    error::AppError,
    modules, ops,
    state::AppState,
    storage::{self, MAX_FILE_BYTES},
};

/// Largest request body accepted, in bytes (2 MiB).
const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;

/// Longest a request may take before it is answered with a gateway timeout.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Longest a slow integration request may take (as on Vercel, where these ran up to 300 s).
const LONG_REQUEST_TIMEOUT: Duration = Duration::from_secs(300);

/// Routes that call outside services in long loops (Shopify fulfilment, PDF reading, WA campaigns).
const LONG_ROUTES: &[&str] = &[
    "/api/receipt-sales/fulfill",
    "/api/receipt-sales/extract",
    "/api/receipt-sales/match",
    "/api/wa-blast/campaigns",
];

/// Most reads accepted in one batch request.
const MAX_BATCH_CALLS: usize = 24;

/// Header a state-changing request must carry (see [`csrf_layer`]).
const CSRF_HEADER: &str = "x-requested-with";

/// Value [`CSRF_HEADER`] must have.
const CSRF_VALUE: &str = "hris";

/// The session a request arrived with, if any. Set by [`session_layer`].
#[derive(Clone)]
pub(crate) struct Caller(pub(crate) Option<Session>);

impl Caller {
    /// The signed-in caller.
    ///
    /// # Returns
    ///
    /// The verified session.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Unauthorized`] when the request carried no valid session.
    pub(crate) fn require(&self) -> Result<&Session, AppError> {
        self.0.as_ref().ok_or(AppError::Unauthorized)
    }
}

/// Builds the application router with all middleware.
///
/// # Arguments
///
/// * `state` - Shared application state.
///
/// # Returns
///
/// The router, ready to serve.
pub fn router(state: AppState) -> Router {
    let api = Router::new()
        .route("/api/q/{op}", get(read_get).post(read_post))
        .route("/api/x/{op}", post(write_post))
        .route("/api/batch", post(batch))
        .route("/api/auth/login", post(login))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/session", get(session_info))
        .route(
            "/api/files/{bucket}",
            post(upload_file).layer(DefaultBodyLimit::max(MAX_FILE_BYTES)),
        )
        .route("/api/files/{bucket}/{*path}", get(open_file))
        .merge(modules::routes())
        .layer(middleware::from_fn_with_state(state.clone(), session_layer))
        .layer(middleware::from_fn(csrf_layer));

    Router::new()
        .merge(api)
        .route("/healthz", get(|| async { "ok" }))
        .route("/readyz", get(ready))
        .fallback(|| async { AppError::UnknownOperation("this address".to_owned()) })
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(middleware::from_fn(timeout_layer))
        // Brotli and Zstandard first, gzip for anything older.
        .layer(CompressionLayer::new().br(true).zstd(true).gzip(true))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

/// Answers 504 when a request takes longer than its route allows.
///
/// Most routes get [`REQUEST_TIMEOUT`]; the integration routes in
/// [`LONG_ROUTES`] (and anything below them) get [`LONG_REQUEST_TIMEOUT`].
///
/// # Arguments
///
/// * `request` - The incoming request.
/// * `next` - The rest of the stack.
///
/// # Returns
///
/// The downstream response, or 504 on timeout.
async fn timeout_layer(request: Request, next: Next) -> Response {
    let limit = if is_long_route(request.uri().path()) {
        LONG_REQUEST_TIMEOUT
    } else {
        REQUEST_TIMEOUT
    };
    match tokio::time::timeout(limit, next.run(request)).await {
        Ok(response) => response,
        Err(_) => StatusCode::GATEWAY_TIMEOUT.into_response(),
    }
}

/// Whether `path` is one of [`LONG_ROUTES`] or below one.
///
/// # Arguments
///
/// * `path` - Request path.
///
/// # Returns
///
/// `true` for a long-running route.
fn is_long_route(path: &str) -> bool {
    LONG_ROUTES
        .iter()
        .any(|route| path == *route || path.strip_prefix(route).is_some_and(|rest| rest.starts_with('/')))
}

/// Rejects state-changing requests that could have come from another site.
///
/// Such requests must carry a header a cross-site form cannot set (the CSRF
/// marker or `Authorization`), or come from a browser that marks them
/// `Sec-Fetch-Site: same-origin`. Together
/// with `SameSite=Lax` cookies this closes CSRF without any server-side state.
///
/// # Arguments
///
/// * `request` - The incoming request.
/// * `next` - The rest of the stack.
///
/// # Returns
///
/// The downstream response, or 403 when the header is missing.
async fn csrf_layer(request: Request, next: Next) -> Response {
    let safe = request.method() == Method::GET || request.method() == Method::HEAD;
    let marked = request.headers().get(CSRF_HEADER).is_some_and(|v| v == CSRF_VALUE);
    // The browser sets Sec-Fetch-Site itself and a page cannot change it, so this
    // also clears the components copied from the Next.js app, whose plain fetch()
    // calls carry no custom header.
    let same_origin = request
        .headers()
        .get("sec-fetch-site")
        .is_some_and(|v| v == "same-origin");
    // Machine endpoints authenticate with `Authorization: Bearer <secret>`. A
    // cross-site form cannot set that header, and a cross-origin fetch() with it
    // needs a CORS preflight this API never grants, so such requests are not CSRF.
    let bearer = request.headers().contains_key(header::AUTHORIZATION);
    if !safe && !marked && !same_origin && !bearer {
        return AppError::Forbidden("Permintaan ditolak (pemeriksaan asal permintaan).".to_owned()).into_response();
    }
    next.run(request).await
}

/// Resolves the caller from the session cookies.
///
/// An expired access token is renewed with the refresh token, and the renewed
/// cookies are written back on the response. Cookies that no longer identify
/// anyone are cleared.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `request` - The incoming request.
/// * `next` - The rest of the stack.
///
/// # Returns
///
/// The downstream response, possibly with refreshed or cleared session cookies.
async fn session_layer(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    let access = read_cookie(request.headers(), ACCESS_COOKIE).map(str::to_owned);
    let refresh = read_cookie(request.headers(), REFRESH_COOKIE).map(str::to_owned);
    let had_cookies = access.is_some() || refresh.is_some();

    let mut session = None;
    let mut renewed: Option<Tokens> = None;
    if let Some(token) = &access {
        session = state.auth.verify(token).await.ok();
    }
    if session.is_none()
        && let Some(token) = &refresh
        && let Ok(tokens) = state.auth.refresh(token).await
    {
        session = state.auth.verify(&tokens.access_token).await.ok();
        if session.is_some() {
            renewed = Some(tokens);
        }
    }

    let signed_in = session.is_some();
    request.extensions_mut().insert(Caller(session));
    let mut response = next.run(request).await;

    // Login and logout manage the cookies themselves.
    if !response.headers().contains_key(header::SET_COOKIE) {
        if let Some(tokens) = renewed {
            state.auth.set_session_cookies(response.headers_mut(), &tokens);
        } else if had_cookies && !signed_in {
            state.auth.clear_session_cookies(response.headers_mut());
        }
    }
    response
}

/// Wraps JSON text in a response that no shared cache may store.
///
/// # Arguments
///
/// * `body` - JSON text, passed through untouched.
///
/// # Returns
///
/// A `200 OK` JSON response marked `private, no-store`.
fn json_response(body: Bytes) -> Response {
    let mut response = Response::new(Body::from(body));
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// Finds an operation and checks it is being called through the right door.
///
/// # Arguments
///
/// * `name` - Operation name from the path.
/// * `write` - Whether the request came in on the write route.
///
/// # Returns
///
/// The operation.
///
/// # Errors
///
/// Returns [`AppError::UnknownOperation`] for an unknown name and
/// [`AppError::BadRequest`] when a read is sent to the write route or vice versa.
fn find_op(name: &str, write: bool) -> Result<&'static ops::Op, AppError> {
    let op = ops::find(name).ok_or_else(|| AppError::UnknownOperation(name.to_owned()))?;
    if op.write == write {
        return Ok(op);
    }
    Err(AppError::BadRequest(if op.write {
        format!("Operation \"{name}\" changes data and must be sent to /api/x/{name}.")
    } else {
        format!("Operation \"{name}\" only reads data and must be sent to /api/q/{name}.")
    }))
}

/// `GET /api/q/{op}`: a read whose arguments are the query string.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - Session resolved by [`session_layer`].
/// * `name` - Operation name.
/// * `query` - Query-string arguments, all strings.
///
/// # Returns
///
/// The operation's JSON result.
///
/// # Errors
///
/// Returns [`AppError`] when not signed in, for an unknown operation, or when the operation fails.
async fn read_get(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(name): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Response, AppError> {
    let op = find_op(&name, false)?;
    let args = Value::Object(
        query
            .into_iter()
            .map(|(k, v)| (k, Value::String(v)))
            .collect::<Map<_, _>>(),
    );
    Ok(json_response(state.run(caller.require()?, op, &args).await?))
}

/// `POST /api/q/{op}`: a read whose arguments are a JSON body (for long filters).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - Session resolved by [`session_layer`].
/// * `name` - Operation name.
/// * `args` - JSON arguments.
///
/// # Returns
///
/// The operation's JSON result.
///
/// # Errors
///
/// Returns [`AppError`] when not signed in, for an unknown operation, or when the operation fails.
async fn read_post(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(name): Path<String>,
    Json(args): Json<Value>,
) -> Result<Response, AppError> {
    let op = find_op(&name, false)?;
    Ok(json_response(state.run(caller.require()?, op, &args).await?))
}

/// `POST /api/x/{op}`: an operation that changes data.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - Session resolved by [`session_layer`].
/// * `name` - Operation name.
/// * `args` - JSON arguments.
///
/// # Returns
///
/// The operation's JSON result.
///
/// # Errors
///
/// Returns [`AppError`] when not signed in, for an unknown operation, or when the
/// database refuses the change.
async fn write_post(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(name): Path<String>,
    Json(args): Json<Value>,
) -> Result<Response, AppError> {
    let op = find_op(&name, true)?;
    Ok(json_response(state.run(caller.require()?, op, &args).await?))
}

/// One read inside a batch request.
#[derive(Deserialize)]
struct BatchCall {
    /// Operation name.
    op: String,

    /// Its arguments.
    #[serde(default)]
    args: Value,
}

/// `POST /api/batch`: several reads in one request.
///
/// A page usually needs several reads. Sending them together and running them
/// concurrently costs one HTTP round trip and, in wall-clock terms, one
/// database round trip: the slowest of them, not their sum.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - Session resolved by [`session_layer`].
/// * `calls` - Reads to run, keyed by the name each result is returned under.
///
/// # Returns
///
/// A JSON object with one result per key.
///
/// # Errors
///
/// Returns [`AppError`] when not signed in, when the batch is too large or contains
/// a write, or when any of the reads fails.
async fn batch(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Json(calls): Json<HashMap<String, BatchCall>>,
) -> Result<Response, AppError> {
    let session = caller.require()?;
    if calls.len() > MAX_BATCH_CALLS {
        return Err(AppError::BadRequest(
            "Terlalu banyak operasi dalam satu permintaan.".to_owned(),
        ));
    }
    let mut tasks = tokio::task::JoinSet::new();
    for (key, call) in calls {
        let op = find_op(&call.op, false)?;
        let (state, session) = (state.clone(), session.clone());
        tasks.spawn(async move { (key, state.run(&session, op, &call.args).await) });
    }

    // Results are already JSON text: splice them into one object without re-parsing.
    let mut body = Vec::with_capacity(4096);
    body.push(b'{');
    while let Some(joined) = tasks.join_next().await {
        let (key, result) = joined.map_err(|_| AppError::Internal)?;
        let value = result?;
        if body.len() > 1 {
            body.push(b',');
        }
        body.extend_from_slice(serde_json::to_string(&key).map_err(|_| AppError::Internal)?.as_bytes());
        body.push(b':');
        body.extend_from_slice(&value);
    }
    body.push(b'}');
    Ok(json_response(Bytes::from(body)))
}

/// `POST /api/files/{bucket}`: stores one file for the caller.
///
/// The body is the file itself, its `Content-Type` the file's type. The name is
/// chosen here, `<folder>/<random uuid>.<ext>`: the folder is `?folder=` when
/// given (checked against the bucket's rule; the storage policies decide
/// whether the caller may write there), else the caller's employee id.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - Session resolved by [`session_layer`].
/// * `bucket_id` - Bucket from the path.
/// * `query` - `folder`, optional.
/// * `headers` - Request headers (for the content type).
/// * `body` - File content.
///
/// # Returns
///
/// `{"path": "..."}`: the stored object's path, to be saved on the record.
///
/// # Errors
///
/// Returns [`AppError`] when not signed in, for an unknown bucket or file type, an
/// account without an employee record, or when storage refuses the file.
async fn upload_file(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(bucket_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: axum::http::HeaderMap,
    body: Bytes,
) -> Result<Response, AppError> {
    let session = caller.require()?;
    let bucket = storage::bucket(&bucket_id).ok_or_else(|| AppError::UnknownOperation(bucket_id.clone()))?;
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let ext = bucket
        .extension(content_type)
        .ok_or_else(|| AppError::BadRequest("invalid_file_type".to_owned()))?;
    if body.is_empty() {
        return Err(AppError::BadRequest("invalid_input".to_owned()));
    }
    let folder = match query.get("folder").filter(|f| !f.is_empty()) {
        Some(folder) if bucket.valid_folder(folder) => folder.clone(),
        Some(_) => return Err(AppError::BadRequest("invalid_folder".to_owned())),
        None => {
            let profile: Value =
                serde_json::from_slice(&state.profile(session).await?).map_err(|_| AppError::Internal)?;
            profile
                .get("employeeId")
                .and_then(Value::as_str)
                .ok_or_else(|| AppError::Forbidden("no_employee".to_owned()))?
                .to_owned()
        }
    };
    let path = format!("{folder}/{}.{ext}", uuid::Uuid::new_v4());
    let essence = content_type.split(';').next().unwrap_or(content_type).trim();
    state
        .storage
        .upload(&session.access_token, bucket.id, &path, essence, body, false)
        .await?;
    Ok(json_response(Bytes::from(
        serde_json::json!({ "path": path }).to_string(),
    )))
}

/// A small page that explains why a file could not be opened.
///
/// # Arguments
///
/// * `status` - Status to answer with.
/// * `title` - Heading.
/// * `text` - Explanation and what to do.
///
/// # Returns
///
/// An HTML response.
pub(crate) fn file_message(status: StatusCode, title: &str, text: &str) -> Response {
    let html = format!(
        "<!doctype html><html lang=\"id\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
<title>{title} · Treelogy HRIS</title><style>body{{margin:0;min-height:100dvh;display:grid;place-items:center;background:#f6f4ea;\
font-family:system-ui,sans-serif;color:#1f241b;padding:24px}}div{{max-width:26rem;background:#fff;border:1px solid #e2e0d2;\
border-radius:1.25rem;padding:28px}}h1{{margin:0 0 8px;font-size:1.125rem}}p{{margin:0;font-size:.875rem;line-height:1.6;color:#5c6354}}</style>\
</head><body><div><h1>{title}</h1><p>{text}</p></div></body></html>"
    );
    let mut response = (status, html).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// `GET /api/files/{bucket}/{*path}`: opens a stored file.
///
/// Answers with a redirect to a link that works for two minutes, issued with the
/// caller's own token: someone who may not read the file gets no link. A visitor
/// who is not signed in is sent to the sign-in page and back here afterwards.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - Session resolved by [`session_layer`].
/// * `bucket_id` - Bucket.
/// * `path` - Object path.
///
/// # Returns
///
/// A redirect, or a page that explains why the file cannot be shown.
async fn open_file(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path((bucket_id, path)): Path<(String, String)>,
) -> Response {
    let Some(bucket) = storage::bucket(&bucket_id).filter(|b| b.valid_path(&path)) else {
        return file_message(
            StatusCode::NOT_FOUND,
            "Tautan berkas tidak valid",
            "Alamat berkas ini tidak dikenali. Buka lampiran dari halaman pengajuannya.",
        );
    };
    let Some(session) = caller.0.as_ref() else {
        // Path segments are UUIDs and an extension: nothing to escape.
        return Redirect::to(&format!("/login?next=/api/files/{}/{path}", bucket.id)).into_response();
    };
    match state.storage.sign(&session.access_token, bucket.id, &path).await {
        Ok(Some(url)) => {
            let mut response = Redirect::to(&url).into_response();
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static(redirect_cache(bucket.id)),
            );
            response
        }
        Ok(None) => file_message(
            StatusCode::NOT_FOUND,
            "Berkas tidak bisa dibuka",
            "Berkasnya tidak ada, atau akun Anda tidak berhak melihatnya. Hubungi Finance bila Anda seharusnya punya akses.",
        ),
        Err(_) => file_message(
            StatusCode::SERVICE_UNAVAILABLE,
            "Penyimpanan berkas sedang tidak bisa dihubungi",
            "Coba buka lagi sebentar lagi.",
        ),
    }
}

/// `Cache-Control` of a file redirect.
///
/// Profile photos sit at a fresh path for every upload and appear many times on
/// a page, so their redirect may be reused while the signed link (two minutes)
/// still works. Every other file is signed anew on each open.
///
/// # Arguments
///
/// * `bucket` - Bucket id.
///
/// # Returns
///
/// The header value.
fn redirect_cache(bucket: &str) -> &'static str {
    if bucket == "avatars" {
        "private, max-age=90"
    } else {
        "private, no-store"
    }
}

/// Body of a sign-in request.
#[derive(Deserialize)]
struct LoginBody {
    /// Account e-mail.
    email: String,

    /// Password as typed.
    password: String,
}

/// `POST /api/auth/login`: signs in and sets the session cookies.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `body` - E-mail and password.
///
/// # Returns
///
/// The caller's profile, with the session cookies set.
///
/// # Errors
///
/// Returns [`AppError`] for missing fields, wrong credentials or an unreachable auth server.
async fn login(State(state): State<AppState>, Json(body): Json<LoginBody>) -> Result<Response, AppError> {
    let email = body.email.trim().to_lowercase();
    if email.is_empty() || body.password.is_empty() {
        return Err(AppError::BadRequest("Isi email dan kata sandi.".to_owned()));
    }
    let tokens = state.auth.sign_in(&email, &body.password).await?;
    let session = state.auth.verify(&tokens.access_token).await?;
    let mut response = json_response(state.profile(&session).await?);
    state.auth.set_session_cookies(response.headers_mut(), &tokens);
    Ok(response)
}

/// `POST /api/auth/logout`: ends the session and clears the cookies.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - Session resolved by [`session_layer`], if any.
///
/// # Returns
///
/// `{"ok":true}` with both session cookies expired.
async fn logout(State(state): State<AppState>, Extension(caller): Extension<Caller>) -> Response {
    if let Some(session) = &caller.0 {
        state.auth.sign_out(&session.access_token).await;
    }
    let mut response = json_response(Bytes::from_static(b"{\"ok\":true}"));
    state.auth.clear_session_cookies(response.headers_mut());
    response
}

/// `GET /api/auth/session`: who is signed in.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - Session resolved by [`session_layer`].
///
/// # Returns
///
/// The caller's profile.
///
/// # Errors
///
/// Returns [`AppError::Unauthorized`] when no valid session came with the request.
async fn session_info(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
) -> Result<Response, AppError> {
    Ok(json_response(state.profile(caller.require()?).await?))
}

/// `GET /readyz`: whether the database answers (for the load balancer and monitoring).
///
/// # Arguments
///
/// * `state` - Shared application state.
///
/// # Returns
///
/// `200 ready`, or `503` when the database cannot be reached.
async fn ready(State(state): State<AppState>) -> Response {
    match state.db.ping().await {
        Ok(()) => "ready".into_response(),
        Err(_) => (StatusCode::SERVICE_UNAVAILABLE, "database unreachable").into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A write cannot be smuggled through the read route (which GET can reach).
    #[test]
    fn operations_are_bound_to_their_route() {
        assert!(find_op("me", false).is_ok());
        assert!(matches!(find_op("me", true), Err(AppError::BadRequest(_))));
        assert!(matches!(
            find_op("drop.everything", true),
            Err(AppError::UnknownOperation(_))
        ));
    }

    #[test]
    fn long_routes_match_exactly_or_below() {
        assert!(super::is_long_route("/api/receipt-sales/fulfill"));
        assert!(super::is_long_route("/api/wa-blast/campaigns/abc/send"));
        assert!(!super::is_long_route("/api/receipt-sales/fulfillx"));
        assert!(!super::is_long_route("/api/leave"));
    }
}
