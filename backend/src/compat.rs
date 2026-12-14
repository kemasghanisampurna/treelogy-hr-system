//! Helpers for routes that answer at the Next.js app's addresses.
//!
//! Components copied from the Next.js app call its route handlers
//! (`/api/leave`, `/api/attendance/clock`, …) and read the status and the
//! `{ "error": "<code>" }` body. A module re-creates those routes (see
//! `crate::modules`) and answers them with an operation: a `hris.*` SQL
//! function whose reply may carry `_status`, used here as the HTTP status and
//! removed from the body.

use std::collections::HashMap;

use axum::{
    Json,
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
};
use serde_json::{Map, Value, json};

use crate::{error::AppError, ops, routes::Caller, state::AppState};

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
pub fn reply(status: StatusCode, body: Value) -> Response {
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
pub fn error(status: StatusCode, code: &str) -> Response {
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
pub fn fail(failure: AppError) -> Response {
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
pub async fn run(state: &AppState, caller: &Caller, name: &str, args: &Value) -> Result<(StatusCode, Value), AppError> {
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
pub async fn answer(state: &AppState, caller: &Caller, name: &str, args: &Value) -> Response {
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
pub fn query_args(query: HashMap<String, String>) -> Value {
    Value::Object(
        query
            .into_iter()
            .map(|(k, v)| (k, Value::String(v)))
            .collect::<Map<_, _>>(),
    )
}

/// Opens a private file: a redirect to a short-lived signed link, as the
/// Next.js file routes (`/api/leave/proof?path=`, …) did. The bucket's storage
/// policies decide, under the caller's own token.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `bucket` - Bucket id.
/// * `path` - Object path from the query string.
/// * `valid` - Path check for this bucket; anything else is answered 404 without asking storage.
///
/// # Returns
///
/// `302` to the file, or `{ "error": "missing_path" | "unauthorized" | "not_found" | "unavailable" }`.
pub async fn open_signed(
    state: &AppState,
    caller: &Caller,
    bucket: &str,
    path: Option<&str>,
    valid: fn(&str) -> bool,
) -> Response {
    let Some(path) = path.filter(|p| !p.is_empty()) else {
        return error(StatusCode::BAD_REQUEST, "missing_path");
    };
    let Some(session) = caller.0.as_ref() else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    if !valid(path) {
        return error(StatusCode::NOT_FOUND, "not_found");
    }
    match state.storage.sign(&session.access_token, bucket, path).await {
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
