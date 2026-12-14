//! Attendance, at the addresses and with the answers of the Next.js app.
//!
//! The attendance components are copied from the Next.js app unchanged, and so
//! is the offline clock queue, which decides whether to retry from the HTTP
//! status alone. These routes therefore keep the Next.js URLs, bodies and
//! status codes. Each one runs a `hris.*` function (migration 0095); a reply
//! may carry `_status`, used as the HTTP status and removed from the body.
//!
//! ```text
//! POST  /api/attendance/clock      clock in or out (selfie as a data URL in the body)
//! PATCH /api/attendance/approvals  HR decides an out-of-area or off-day request
//! GET   /api/attendance/bulk       statuses of a date range     POST  same: save a bulk edit
//! PUT   /api/attendance/settings   photo/location rules and the team geofences
//! GET   /api/attendance/export     records and approved overtime of a range
//! GET   /api/attendance/photo      ?path=  302 to a short-lived link to a selfie
//! ```

use std::collections::HashMap;

use axum::{
    Extension, Json, Router,
    extract::{Query, State},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
    routing::{get, patch, post, put},
};
use base64::Engine as _;
use bytes::Bytes;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::{
    error::AppError,
    ops,
    routes::Caller,
    state::AppState,
    storage::{self, MAX_SELFIE_BYTES, SELFIES},
};

/// The attendance routes; the session and CSRF layers are added by the caller.
///
/// # Returns
///
/// A router to merge into the API.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/attendance/clock", post(clock))
        .route("/api/attendance/approvals", patch(approvals))
        .route("/api/attendance/bulk", get(bulk_read).post(bulk_write))
        .route("/api/attendance/settings", put(settings))
        .route("/api/attendance/export", get(export))
        .route("/api/attendance/photo", get(photo))
}

/// A JSON reply no shared cache may keep.
///
/// # Arguments
///
/// * `status` - HTTP status.
/// * `body` - JSON body.
///
/// # Returns
///
/// The response.
fn reply(status: StatusCode, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// An error in the Next.js shape, `{ "error": "<code>" }`.
///
/// # Arguments
///
/// * `status` - HTTP status.
/// * `code` - Error code the components translate.
///
/// # Returns
///
/// The response.
fn error(status: StatusCode, code: &str) -> Response {
    reply(status, json!({ "error": code }))
}

/// Renders a failure; a missing session answers as the Next.js routes did.
///
/// # Arguments
///
/// * `failure` - What went wrong.
///
/// # Returns
///
/// The response.
fn fail(failure: AppError) -> Response {
    match failure {
        AppError::Unauthorized => error(StatusCode::UNAUTHORIZED, "unauthorized"),
        other => other.into_response(),
    }
}

/// Runs an operation and splits the HTTP status from its reply.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `name` - Operation name (see [`crate::ops`]).
/// * `args` - Its arguments.
///
/// # Returns
///
/// The status (`_status`, or 200) and the body without `_status`.
///
/// # Errors
///
/// Returns [`AppError`] when not signed in or when the database fails.
async fn run(state: &AppState, caller: &Caller, name: &str, args: &Value) -> Result<(StatusCode, Value), AppError> {
    let session = caller.require()?;
    let op = ops::find(name).ok_or(AppError::Internal)?;
    let raw = state.run(session, op, args).await?;
    let mut body: Value = serde_json::from_slice(&raw).map_err(|_| AppError::Internal)?;
    let status = body
        .as_object_mut()
        .and_then(|fields| fields.remove("_status"))
        .and_then(|s| s.as_u64())
        .and_then(|s| u16::try_from(s).ok())
        .and_then(|s| StatusCode::from_u16(s).ok())
        .unwrap_or(StatusCode::OK);
    Ok((status, body))
}

/// Runs an operation and answers with its reply.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `name` - Operation name.
/// * `args` - Its arguments.
///
/// # Returns
///
/// The response.
async fn answer(state: &AppState, caller: &Caller, name: &str, args: &Value) -> Response {
    match run(state, caller, name, args).await {
        Ok((status, body)) => reply(status, body),
        Err(failure) => fail(failure),
    }
}

/// Query-string arguments as a JSON object of strings.
///
/// # Arguments
///
/// * `query` - The parsed query string.
///
/// # Returns
///
/// The object.
fn query_args(query: HashMap<String, String>) -> Value {
    Value::Object(
        query
            .into_iter()
            .map(|(k, v)| (k, Value::String(v)))
            .collect::<Map<_, _>>(),
    )
}

/// Takes the selfie out of a clock body and decodes it.
///
/// # Arguments
///
/// * `body` - The clock body; its `photo` field is removed.
///
/// # Returns
///
/// The JPEG bytes, or `None` when there is no usable image.
fn take_photo(body: &mut Map<String, Value>) -> Option<Bytes> {
    let photo = body.remove("photo")?;
    let encoded = photo.as_str()?.strip_prefix("data:image")?.split_once(',')?.1;
    let bytes = base64::engine::general_purpose::STANDARD.decode(encoded.trim()).ok()?;
    (!bytes.is_empty() && bytes.len() <= MAX_SELFIE_BYTES).then(|| Bytes::from(bytes))
}

/// `POST /api/attendance/clock`.
///
/// The database decides everything, including the selfie's path; the photo
/// is stored afterwards, under the caller's own token. As in the Next.js app,
/// a failed photo upload does not undo the clock.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `body` - `{ direction, lat?, lng?, photo?, note?, clientTime?, confirmOutOfRange?, offDayChoice?, lateReason? }`.
///
/// # Returns
///
/// The Next.js answer: `{ ok, recorded | pending | duplicate, … }`, or an error code.
async fn clock(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Json(body): Json<Value>,
) -> Response {
    let Value::Object(mut fields) = body else {
        return error(StatusCode::BAD_REQUEST, "invalid_input");
    };
    let photo = take_photo(&mut fields);
    fields.insert("hasPhoto".to_owned(), Value::Bool(photo.is_some()));
    let (status, mut body) = match run(&state, &caller, "attendance.clock", &Value::Object(fields)).await {
        Ok(result) => result,
        Err(failure) => return fail(failure),
    };
    let path = body
        .as_object_mut()
        .and_then(|fields| fields.remove("_photoPath"))
        .and_then(|p| p.as_str().map(str::to_owned));
    if status.is_success()
        && let (Some(path), Some(photo), Some(session)) = (path, photo, caller.0.as_ref())
        && let Err(failure) = state
            .storage
            .upload(&session.access_token, SELFIES, &path, "image/jpeg", photo, true)
            .await
    {
        tracing::warn!(%failure, %path, "selfie not stored; the clock itself is recorded");
    }
    reply(status, body)
}

/// `PATCH /api/attendance/approvals`: `{ id, status, approver?, reason? }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR, by RLS).
/// * `body` - The decision.
///
/// # Returns
///
/// `{ ok, request }`, or an error code.
async fn approvals(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Json(body): Json<Value>,
) -> Response {
    answer(&state, &caller, "attendance.decide", &body).await
}

/// `GET /api/attendance/bulk?from&to`: statuses for the bulk editor.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`attendance.manage`).
/// * `query` - `from`, `to` (YYYY-MM-DD).
///
/// # Returns
///
/// `{ ok, records }`, or an error code.
async fn bulk_read(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    answer(&state, &caller, "attendance.bulk_read", &query_args(query)).await
}

/// `POST /api/attendance/bulk`: `{ changes: [{ employeeId, date, status }] }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`attendance.manage`).
/// * `body` - The changes.
///
/// # Returns
///
/// `{ ok, upserted, deleted }`, or an error code.
async fn bulk_write(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Json(body): Json<Value>,
) -> Response {
    answer(&state, &caller, "attendance.bulk", &body).await
}

/// `PUT /api/attendance/settings`: `{ requirePhoto, requireLocation, lateReasonRequired?, geofences }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR, by RLS).
/// * `body` - The settings.
///
/// # Returns
///
/// `{ ok }`, or an error code.
async fn settings(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Json(body): Json<Value>,
) -> Response {
    answer(&state, &caller, "attendance.settings_save", &body).await
}

/// `GET /api/attendance/export?from&to`: what the Excel export needs.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR sees everyone, others themselves, by RLS).
/// * `query` - `from`, `to` (YYYY-MM-DD, at most 750 days).
///
/// # Returns
///
/// `{ ok, records, overtime }`, or an error code.
async fn export(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    answer(&state, &caller, "attendance.export", &query_args(query)).await
}

/// Query of [`photo`].
#[derive(Deserialize)]
struct PhotoQuery {
    /// Selfie path inside the bucket.
    path: Option<String>,
}

/// `GET /api/attendance/photo?path=`: opens a selfie.
///
/// Storage policies decide: the owner and HR may read it.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `query` - The path.
///
/// # Returns
///
/// A redirect to a short-lived link, or an error code.
async fn photo(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<PhotoQuery>,
) -> Response {
    let Some(path) = query.path.filter(|p| !p.is_empty()) else {
        return error(StatusCode::BAD_REQUEST, "missing_path");
    };
    let Some(session) = caller.0.as_ref() else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    if !storage::valid_selfie_path(&path) {
        return error(StatusCode::NOT_FOUND, "not_found");
    }
    match state.storage.sign(&session.access_token, SELFIES, &path).await {
        Ok(Some(url)) => {
            let mut response = Redirect::temporary(&url).into_response();
            response
                .headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
            response
        }
        Ok(None) => error(StatusCode::NOT_FOUND, "not_found"),
        Err(_) => error(StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The selfie leaves the body; only a real image counts as a photo.
    #[test]
    fn photo_is_taken_out_of_the_body() {
        let mut body = Map::new();
        body.insert("photo".to_owned(), json!("data:image/jpeg;base64,/9j/4AAQ"));
        body.insert("direction".to_owned(), json!("in"));
        assert_eq!(
            take_photo(&mut body).as_deref(),
            Some(&[0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10][..])
        );
        assert!(!body.contains_key("photo"));

        body.insert("photo".to_owned(), json!("not an image"));
        assert!(take_photo(&mut body).is_none());
        body.insert("photo".to_owned(), json!("data:image/jpeg;base64,!!!"));
        assert!(take_photo(&mut body).is_none());
        assert!(take_photo(&mut body).is_none());
    }

    /// Every route runs an operation that exists and goes through the right door.
    #[test]
    fn operations_exist() {
        for (name, write) in [
            ("attendance.clock", true),
            ("attendance.decide", true),
            ("attendance.bulk_read", false),
            ("attendance.bulk", true),
            ("attendance.settings_save", true),
            ("attendance.export", false),
        ] {
            assert!(ops::find(name).is_some_and(|op| op.write == write), "{name}");
        }
    }
}
