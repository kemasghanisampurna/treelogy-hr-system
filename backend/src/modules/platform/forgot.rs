//! Lupa kata sandi: a six-digit code by e-mail, then a new password.
//!
//! The routes of `src/app/api/auth/forgot/*` with their bodies and error codes:
//!
//! ```text
//! POST /api/auth/forgot/request  { email }                   → { ok } (also for unknown e-mails)
//! POST /api/auth/forgot/verify   { email, code }             → { ok } | 400 invalid_code
//! POST /api/auth/forgot/reset    { email, code, password }   → { ok } | 400 invalid_code | weak_password
//! ```
//!
//! The caller is signed out, so the codes table is reached through
//! `hris.forgot_*` (system calls, migration 0107) and the password is set
//! with the Auth Admin API (service-role key). Codes are stored hashed with
//! the same pepper as Next.js (`OTP_SECRET`, else the service-role key), so a
//! code requested on one app can be used on the other.

use axum::{Router, extract::State, http::StatusCode, response::Response, routing::post};
use bytes::Bytes;
use reqwest::Method;
use serde_json::{Value, json};
use std::fmt::Write as _;

use sha2::{Digest, Sha256};

use crate::{
    compat::{error, reply},
    state::AppState,
};

use super::{mail, push::random};

/// The forgot-password routes.
///
/// # Returns
///
/// A router to merge into the API.
pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/auth/forgot/request", post(request))
        .route("/api/auth/forgot/verify", post(verify))
        .route("/api/auth/forgot/reset", post(reset))
}

/// `String(value ?? "")` of JavaScript, for the fields of a request body.
///
/// # Arguments
///
/// * `value` - A body field.
///
/// # Returns
///
/// Its text.
fn js_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
        Some(Value::Array(items)) => items.iter().map(|v| js_string(Some(v))).collect::<Vec<_>>().join(","),
        Some(other) => other.to_string(),
    }
}

/// The request body, or `None` when it is not JSON (`invalid_json`).
///
/// # Arguments
///
/// * `body` - Raw body.
///
/// # Returns
///
/// The parsed body.
fn parse(body: &Bytes) -> Option<Value> {
    serde_json::from_slice(body).ok()
}

/// The trimmed, lower-cased e-mail of a body.
///
/// # Arguments
///
/// * `body` - Parsed body.
///
/// # Returns
///
/// The e-mail.
fn email_of(body: &Value) -> String {
    js_string(body.get("email")).trim().to_lowercase()
}

/// `/^[^\s@]+@[^\s@]+\.[^\s@]+$/`.
///
/// # Arguments
///
/// * `email` - Candidate address.
///
/// # Returns
///
/// `true` when it looks like an address.
fn valid_email(email: &str) -> bool {
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    let clean = |s: &str| !s.is_empty() && !s.contains('@') && !s.chars().any(char::is_whitespace);
    if !clean(local) || !clean(domain) {
        return false;
    }
    // A dot with at least one character on each side.
    domain
        .char_indices()
        .any(|(i, c)| c == '.' && i > 0 && i + 1 < domain.len())
}

/// `/^\d{6}$/`.
///
/// # Arguments
///
/// * `code` - Candidate code.
///
/// # Returns
///
/// `true` for exactly six ASCII digits.
fn valid_code(code: &str) -> bool {
    code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit())
}

/// The pepper of `src/lib/otp.ts`.
///
/// # Arguments
///
/// * `service_key` - The configured service-role key.
///
/// # Returns
///
/// `OTP_SECRET`, else the service-role key, else `treelogy-otp`.
fn pepper(service_key: Option<&str>) -> String {
    mail::env("OTP_SECRET")
        .or_else(|| service_key.map(str::to_owned))
        .unwrap_or_else(|| "treelogy-otp".to_owned())
}

/// `hashCode()`: SHA-256 hex of `<email>.<code>.<pepper>`.
///
/// # Arguments
///
/// * `code` - The six digits.
/// * `email` - The address (lower-cased here).
/// * `pepper` - The secret pepper.
///
/// # Returns
///
/// The hex digest.
fn hash_code(code: &str, email: &str, pepper: &str) -> String {
    let digest = Sha256::digest(format!("{}.{code}.{pepper}", email.to_lowercase()).as_bytes());
    digest.iter().fold(String::with_capacity(64), |mut hex, b| {
        let _ = write!(hex, "{b:02x}");
        hex
    })
}

/// `generateCode()`: a uniform random number below one million, zero-padded.
///
/// # Returns
///
/// The code.
///
/// # Errors
///
/// A message when no randomness is available.
fn generate_code() -> Result<String, String> {
    // Rejection sampling keeps every code equally likely.
    loop {
        let mut bytes = [0_u8; 4];
        random(&mut bytes)?;
        let n = u32::from_le_bytes(bytes);
        if n < 4_294_000_000 {
            return Ok(format!("{:06}", n % 1_000_000));
        }
    }
}

/// Calls a `hris.forgot_*` function as the system.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `sql` - The statement.
/// * `args` - Its argument.
///
/// # Returns
///
/// The JSON reply.
///
/// # Errors
///
/// The database error.
async fn call(state: &AppState, sql: &'static str, args: &Value) -> Result<Value, sqlx::Error> {
    let raw = state.db.system(sql, args).await?;
    Ok(serde_json::from_slice(&raw).unwrap_or_default())
}

/// `POST /api/auth/forgot/request`: e-mails a code when the account exists.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `body` - `{ email }`.
///
/// # Returns
///
/// `{ ok: true }` whether or not the e-mail exists, or an error code.
async fn request(State(state): State<AppState>, body: Bytes) -> Response {
    let Some(body) = parse(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };
    let email = email_of(&body);
    if !valid_email(&email) {
        return error(StatusCode::BAD_REQUEST, "invalid_email");
    }
    if !state.admin.available() || !mail::configured() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "not_configured");
    }
    let code = match generate_code() {
        Ok(code) => code,
        Err(failure) => {
            tracing::error!(%failure, "[forgot/request] no randomness");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "server_error");
        }
    };
    let hash = hash_code(&code, &email, &pepper(state.config.service_role_key.as_deref()));
    // Looks the account up, applies the 45 s resend cooldown and stores the code.
    let issued = match call(
        &state,
        "select hris.forgot_issue($1)::text",
        &json!({ "email": email, "codeHash": hash }),
    )
    .await
    {
        Ok(issued) => issued,
        Err(failure @ sqlx::Error::Database(_)) => {
            tracing::error!(%failure, "[forgot/request] could not issue reset code");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "server_error");
        }
        Err(failure) => {
            tracing::error!(%failure, "[forgot/request] user lookup failed");
            return error(StatusCode::SERVICE_UNAVAILABLE, "lookup_unavailable");
        }
    };
    // Unknown e-mail or just sent one: the same answer for any address.
    if issued.get("issued").and_then(Value::as_bool) != Some(true) {
        return reply(StatusCode::OK, json!({ "ok": true }));
    }
    if let Err(failure) = mail::send_otp(&email, &code).await {
        tracing::error!(%failure, "[forgot/request] OTP email send FAILED (SMTP) for an existing user");
        if let Err(failure) = call(
            &state,
            "select hris.forgot_discard($1)::text",
            &json!({ "email": email }),
        )
        .await
        {
            tracing::error!(%failure, "[forgot/request] could not drop the unsent code");
        }
        return error(StatusCode::BAD_GATEWAY, "send_failed");
    }
    reply(StatusCode::OK, json!({ "ok": true }))
}

/// Checks a code (`checkCode()`): five attempts, ten minutes, the latest unused code.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `email` - The address.
/// * `code` - The six digits.
///
/// # Returns
///
/// `{ valid, id?, userId? }`.
///
/// # Errors
///
/// The database error.
async fn check(state: &AppState, email: &str, code: &str) -> Result<Value, sqlx::Error> {
    let hash = hash_code(code, email, &pepper(state.config.service_role_key.as_deref()));
    call(
        state,
        "select hris.forgot_check($1)::text",
        &json!({ "email": email, "codeHash": hash }),
    )
    .await
}

/// `POST /api/auth/forgot/verify`: checks a code without using it up.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `body` - `{ email, code }`.
///
/// # Returns
///
/// `{ ok: true }` or an error code.
async fn verify(State(state): State<AppState>, body: Bytes) -> Response {
    let Some(body) = parse(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };
    let email = email_of(&body);
    let code = js_string(body.get("code")).trim().to_owned();
    if !valid_code(&code) {
        return error(StatusCode::BAD_REQUEST, "invalid_code");
    }
    if !state.admin.available() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "not_configured");
    }
    match check(&state, &email, &code).await {
        Ok(result) if result.get("valid").and_then(Value::as_bool) == Some(true) => {
            reply(StatusCode::OK, json!({ "ok": true }))
        }
        Ok(_) => error(StatusCode::BAD_REQUEST, "invalid_code"),
        Err(failure) => {
            tracing::error!(%failure, "[forgot/verify]");
            error(StatusCode::INTERNAL_SERVER_ERROR, "server_error")
        }
    }
}

/// `POST /api/auth/forgot/reset`: checks the code once more, sets the password, uses the code up.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `body` - `{ email, code, password }`.
///
/// # Returns
///
/// `{ ok: true }` or an error code.
async fn reset(State(state): State<AppState>, body: Bytes) -> Response {
    let Some(body) = parse(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };
    let email = email_of(&body);
    let code = js_string(body.get("code")).trim().to_owned();
    let password = js_string(body.get("password"));
    if !valid_code(&code) {
        return error(StatusCode::BAD_REQUEST, "invalid_code");
    }
    // `password.length` counts UTF-16 units in JavaScript.
    if password.encode_utf16().count() < 8 {
        return error(StatusCode::BAD_REQUEST, "weak_password");
    }
    if !state.admin.available() {
        return error(StatusCode::SERVICE_UNAVAILABLE, "not_configured");
    }
    let result = match check(&state, &email, &code).await {
        Ok(result) => result,
        Err(failure) => {
            tracing::error!(%failure, "[forgot/reset]");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "server_error");
        }
    };
    let (Some(true), Some(id), Some(user)) = (
        result.get("valid").and_then(Value::as_bool),
        result.get("id").and_then(Value::as_str),
        result.get("userId").and_then(Value::as_str),
    ) else {
        return error(StatusCode::BAD_REQUEST, "invalid_code");
    };
    let path = format!("/users/{user}");
    if let Err(failure) = state
        .admin
        .request(Method::PUT, &path, Some(&json!({ "password": password })))
        .await
    {
        tracing::error!(%failure, "[forgot/reset] updateUser");
        return error(StatusCode::INTERNAL_SERVER_ERROR, "server_error");
    }
    if let Err(failure) = call(&state, "select hris.forgot_consume($1)::text", &json!({ "id": id })).await {
        tracing::error!(%failure, "[forgot/reset] could not consume the code");
        return error(StatusCode::INTERNAL_SERVER_ERROR, "server_error");
    }
    reply(StatusCode::OK, json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The Next.js e-mail pattern, edge cases included.
    #[test]
    fn email_pattern() {
        assert!(valid_email("a@b.co"));
        assert!(valid_email("kemas.ghani@treelogy.com"));
        assert!(!valid_email("a@b"));
        assert!(!valid_email("a@.b"));
        assert!(!valid_email("a@b."));
        assert!(!valid_email("a b@c.d"));
        assert!(!valid_email("a@b@c.d"));
        assert!(!valid_email("undefined"));
    }

    /// Codes hash like `hashCode()` of Next.js (`sha256("<email>.<code>.<pepper>")`).
    #[test]
    fn hashing() {
        // node -e 'console.log(require("crypto").createHash("sha256").update("a@b.co.123456.pep").digest("hex"))'
        assert_eq!(
            hash_code("123456", "A@B.co", "pep"),
            "77e7f4cd417a4baa3bc557f5f2605978a9f3cb0c9dd67fcca844827ab99562e4"
        );
        let code = generate_code().unwrap();
        assert!(valid_code(&code));
        assert!(!valid_code("12345a"));
        assert_eq!(js_string(Some(&json!(12))), "12");
        assert_eq!(js_string(None), "");
    }
}
