//! Signed links to payment-request attachments (`src/lib/file-link.ts` and
//! `/api/payment-requests/file` of the Next.js app).
//!
//! The exported payment sheet is read by Finance, managers and sometimes
//! auditors, not all of whom have an HRIS account. Each attachment link there
//! carries an HMAC of its path, so it opens without signing in, for that one
//! path only; the bucket stays private. A link without a signature still needs
//! a session and storage RLS, so older links keep working for those entitled.
//!
//! The key is `FILE_LINK_SECRET`, else the service-role key, exactly as in
//! Next.js: links already handed out by the Next.js app open here too.
//!
//! ```text
//! GET /api/payment-requests/file?path=&t=   open one attachment (redirect)
//! GET /api/payment-requests/file-links      signed links of the caller's visible requests
//! ```

use std::{collections::HashMap, fmt::Write as _};

use axum::{
    Extension, Router,
    extract::{Query, State},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
    routing::get,
};
use base64::Engine as _;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::{Map, Value, json};
use sha2::Sha256;

use crate::{
    compat::{fail, reply, run},
    ops::Op,
    routes::{Caller, file_message},
    state::AppState,
};

/// This module runs the existing `payment.list` operation only.
pub static OPS: &[Op] = &[];

/// Bucket of the attachments.
const BUCKET: &str = "payment-files";

/// How long a storage link issued here works, as in Next.js.
const LINK_SECONDS: u32 = 120;

/// Routes of this module.
///
/// # Returns
///
/// A router to merge into the API.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/payment-requests/file", get(open))
        .route("/api/payment-requests/file-links", get(links))
}

/// The signing key: `FILE_LINK_SECRET`, else the service-role key.
///
/// # Arguments
///
/// * `state` - Shared application state.
///
/// # Returns
///
/// The key, or `None` when neither is set (links then go out unsigned).
fn secret(state: &AppState) -> Option<String> {
    std::env::var("FILE_LINK_SECRET")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| state.config.service_role_key.clone().filter(|s| !s.is_empty()))
}

/// `signFilePath()`: base64url (no padding) HMAC-SHA256 of the path.
///
/// # Arguments
///
/// * `key` - Signing key.
/// * `path` - Object path.
///
/// # Returns
///
/// The token.
fn sign(key: &str, path: &str) -> String {
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(key.as_bytes()) else {
        return String::new();
    };
    mac.update(path.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

/// `verifyFileToken()`: whether `token` is the path's signature (time independent).
///
/// # Arguments
///
/// * `key` - Signing key, if any.
/// * `path` - Object path.
/// * `token` - The `t` parameter, if any.
///
/// # Returns
///
/// `true` for a valid signature.
fn verify(key: Option<&str>, path: &str, token: Option<&str>) -> bool {
    let (Some(key), Some(token)) = (key, token) else {
        return false;
    };
    let expected = sign(key, path);
    expected.len() == token.len()
        && expected
            .bytes()
            .zip(token.bytes())
            .fold(0_u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

/// `encodeURIComponent()`.
///
/// # Arguments
///
/// * `s` - Text.
///
/// # Returns
///
/// The encoded text.
fn encode_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(char::from(b));
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

/// `signedFileUrl()`: the full link written to the export.
///
/// # Arguments
///
/// * `origin` - Public origin of the app.
/// * `key` - Signing key, if any.
/// * `path` - Object path.
///
/// # Returns
///
/// `<origin>/api/payment-requests/file?path=...&t=...`.
fn signed_url(origin: &str, key: Option<&str>, path: &str) -> String {
    let token = key.map(|k| sign(k, path)).unwrap_or_default();
    let mut q = format!("path={}", encode_component(path));
    if !token.is_empty() {
        q.push_str("&t=");
        q.push_str(&encode_component(&token));
    }
    format!("{}/api/payment-requests/file?{q}", origin.trim_end_matches('/'))
}

/// A redirect to a storage link, never cached.
///
/// # Arguments
///
/// * `url` - Where to.
///
/// # Returns
///
/// The response.
fn go(url: &str) -> Response {
    let mut response = Redirect::to(url).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    response
}

/// `GET /api/payment-requests/file?path=&t=`: opens one attachment.
///
/// A valid signature opens it without a session (service role); otherwise the
/// caller must be signed in and storage RLS decides. Every failure is a page a
/// person can read, worded as in Next.js.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller, if signed in.
/// * `query` - `path` and `t`.
///
/// # Returns
///
/// A redirect to the file, or an explanation page.
async fn open(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let Some(path) = query.get("path").filter(|p| !p.is_empty()) else {
        return file_message(
            StatusCode::BAD_REQUEST,
            "Tautan tidak lengkap",
            "Alamat berkas tidak disertakan. Salin ulang tautannya dari kolom lampiran di Google Sheet.",
        );
    };
    let key = secret(&state);

    if verify(key.as_deref(), path, query.get("t").map(String::as_str)) {
        return match state.admin.sign_object(BUCKET, path, LINK_SECONDS).await {
            Ok(Some(url)) => go(&url),
            Ok(None) => file_message(
                StatusCode::NOT_FOUND,
                "Berkas sudah tidak ada",
                "Tautannya sah, tetapi berkasnya tidak lagi tersimpan — biasanya karena pengajuannya sudah dihapus. Hubungi HR bila lampiran ini masih dibutuhkan.",
            ),
            Err(_) => reply(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "unavailable" })),
        };
    }

    let Some(session) = caller.0.as_ref() else {
        return file_message(
            StatusCode::UNAUTHORIZED,
            "Tautan lama, perlu masuk dulu",
            "Tautan ini dibuat sebelum sistem menerbitkan tautan yang bisa dibuka siapa pun. Masuk ke aplikasi Treelogy Workspace lalu buka lagi, atau minta HR mengirimkan tautan terbarunya.",
        );
    };
    match state.storage.sign(&session.access_token, BUCKET, path).await {
        Ok(Some(url)) => go(&url),
        Ok(None) => file_message(
            StatusCode::NOT_FOUND,
            "Berkas tidak bisa dibuka",
            "Berkasnya sudah tidak tersimpan, atau akun Anda tidak berhak membukanya. Minta HR mengirimkan tautan terbarunya.",
        ),
        Err(_) => reply(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "unavailable" })),
    }
}

/// `GET /api/payment-requests/file-links`: the signed attachment links of
/// every request the caller may see (`payment.list`, as the caller under RLS),
/// so the key never leaves the API and nobody can sign a path they cannot see.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
///
/// # Returns
///
/// `{ <request id>: { invoices: [url], approval: url | "" } }`.
async fn links(State(state): State<AppState>, Extension(caller): Extension<Caller>) -> Response {
    let list = match run(&state, &caller, "payment.list", &json!({})).await {
        Ok((status, body)) if status.is_success() => body,
        Ok((status, body)) => return reply(status, body),
        Err(failure) => return fail(failure),
    };
    let key = secret(&state);
    let origin = state.config.public_url.as_str();
    let mut out = Map::new();
    for r in list.as_array().into_iter().flatten() {
        let Some(id) = r.get("id").and_then(Value::as_str) else {
            continue;
        };
        let invoices: Vec<Value> = r
            .get("invoicePaths")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(|p| Value::String(signed_url(origin, key.as_deref(), p)))
            .collect();
        let approval = r
            .get("approvalPath")
            .and_then(Value::as_str)
            .filter(|p| !p.is_empty())
            .map(|p| signed_url(origin, key.as_deref(), p))
            .unwrap_or_default();
        out.insert(id.to_owned(), json!({ "invoices": invoices, "approval": approval }));
    }
    reply(StatusCode::OK, Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Same token as Node's `createHmac("sha256", k).update(p).digest("base64url")`.
    #[test]
    fn token_matches_node() {
        // node -e 'console.log(require("crypto").createHmac("sha256","k").update("a/b c.pdf").digest("base64url"))'
        assert_eq!(sign("k", "a/b c.pdf"), "6DO7eTRZN8eSN7dfD90IyzcAn9SzHnDE9FOYYC15j1I");
        assert!(verify(Some("k"), "a/b c.pdf", Some(&sign("k", "a/b c.pdf"))));
        assert!(!verify(Some("k"), "a/b c.pdf", Some("x")));
        assert!(!verify(Some("k"), "other.pdf", Some(&sign("k", "a/b c.pdf"))));
        assert!(!verify(None, "a/b c.pdf", Some("x")));
    }

    /// `encodeURIComponent` keeps the same characters.
    #[test]
    fn url_shape() {
        assert_eq!(
            signed_url("https://x.test/", None, "u/1 2.pdf"),
            "https://x.test/api/payment-requests/file?path=u%2F1%202.pdf"
        );
        assert!(
            signed_url("https://x.test", Some("k"), "a/b c.pdf")
                .ends_with("&t=6DO7eTRZN8eSN7dfD90IyzcAn9SzHnDE9FOYYC15j1I")
        );
    }
}
