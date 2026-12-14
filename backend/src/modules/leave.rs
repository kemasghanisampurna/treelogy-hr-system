//! Cuti & izin and tabungan libur, at the addresses and with the answers of the Next.js app.
//!
//! The leave components are copied from the Next.js app unchanged, so these
//! routes keep its URLs, bodies, status codes and `{ "error": "<code>" }`
//! answers. Each one runs a `hris.*` function (migration 0100); a reply may
//! carry `_status`, used as the HTTP status and removed from the body.
//!
//! ```text
//! POST  /api/leave        create a leave/permission request
//! PUT   /api/leave        the requester fixes a pending or rejected request and resubmits it
//! PATCH /api/leave        approve / reject / reset (atasan first, then HR)
//! GET   /api/leave/proof  ?path=  302 to a short-lived link to a proof file
//! POST  /api/tabungan     create a tabungan libur entry (withdrawal, or a manual HR deposit)
//! PATCH /api/tabungan     approve / reject an entry, keeping the cached balance in step
//! ```
//!
//! A proof normally arrives as a storage path (the browser uploads first, see
//! `/api/files/leave-proofs`). The Next.js routes also took a `data:` URL in
//! `proofFile`; that fallback is kept: the request is validated first, then
//! the file is stored under the caller's own token, then the row is written.

use axum::{
    Extension, Router,
    extract::{Query, State},
    http::StatusCode,
    response::Response,
    routing::{get, post},
};
use base64::Engine as _;
use bytes::Bytes;
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

use crate::{
    compat::{answer, error, fail, open_signed, reply, run},
    ops::{Op, read, write},
    routes::Caller,
    state::AppState,
    storage,
};

/// Operations of this module (migration 0100). A reply's `_status` becomes the HTTP status.
pub static OPS: &[Op] = &[
    read("leave.page", "select hris.leave_page()"),
    write("leave.create", "select hris.leave_create($1)"),
    write("leave.revise", "select hris.leave_revise($1)"),
    write("leave.decide", "select hris.leave_decide($1)"),
    write("tabungan.create", "select hris.tabungan_create($1)"),
    write("tabungan.decide", "select hris.tabungan_decide($1)"),
];

/// Bucket of the leave proofs (`<employee id>/<uuid>.<ext>`).
const LEAVE_PROOFS: &str = "leave-proofs";

/// Bucket of the tabungan libur proofs, written only by the `proofFile` fallback.
const TABUNGAN_PROOFS: &str = "tabungan-proofs";

/// Largest proof accepted as a data URL, in bytes (the Next.js `PROOF_MAX_BYTES`).
const PROOF_MAX_BYTES: usize = 5 * 1024 * 1024;

/// Content types a proof may have, and the extension each is stored under.
const PROOF_TYPES: &[(&str, &str)] = &[
    ("image/jpeg", "jpg"),
    ("image/png", "png"),
    ("image/webp", "webp"),
    ("image/heic", "heic"),
    ("application/pdf", "pdf"),
];

/// The leave and tabungan routes; the session and CSRF layers are added by the caller.
///
/// # Returns
///
/// A router to merge into the API.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/leave", post(create).put(revise).patch(decide))
        .route("/api/leave/proof", get(proof))
        .route("/api/tabungan", post(tabungan_create).patch(tabungan_decide))
}

/// Parses a request body as the Next.js routes did (`await req.json()`).
///
/// # Arguments
///
/// * `body` - The raw body.
///
/// # Returns
///
/// The JSON value.
///
/// # Errors
///
/// Returns the `400 { "error": "invalid_json" }` response when the body is not JSON.
fn parse(body: &[u8]) -> Result<Value, Response> {
    serde_json::from_slice(body).map_err(|_| error(StatusCode::BAD_REQUEST, "invalid_json"))
}

/// JavaScript truthiness of a body field (`if (body.x)`).
///
/// # Arguments
///
/// * `value` - The field, if present.
///
/// # Returns
///
/// `false` for a missing field, `null`, `false`, `0` and `""`; `true` otherwise.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// A proof sent as a `data:<mime>;base64,…` URL.
#[derive(Debug)]
struct DataProof {
    /// Content type from the URL.
    mime: &'static str,

    /// Extension the file is stored under.
    ext: &'static str,

    /// The decoded file.
    bytes: Bytes,
}

/// Decodes a `proofFile` data URL as the Next.js routes did (`parseDataUrl` plus the type and size checks).
///
/// # Arguments
///
/// * `value` - The `proofFile` field.
///
/// # Returns
///
/// The proof.
///
/// # Errors
///
/// Returns the Next.js error code: `invalid_proof_type` (not a data URL of an
/// image or PDF) or `proof_too_large` (over 5 MB).
fn data_proof(value: &Value) -> Result<DataProof, &'static str> {
    let (mime, encoded) = value
        .as_str()
        .and_then(|s| s.strip_prefix("data:"))
        .and_then(|s| s.split_once(";base64,"))
        .filter(|(mime, encoded)| !mime.is_empty() && !mime.contains(';') && !encoded.is_empty())
        .ok_or("invalid_proof_type")?;
    let (mime, ext) = PROOF_TYPES
        .iter()
        .find(|(m, _)| *m == mime)
        .copied()
        .ok_or("invalid_proof_type")?;
    // Buffer.from(…, "base64") ignores whitespace and missing padding.
    let compact: String = encoded.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD_NO_PAD
        .decode(compact.trim_end_matches('='))
        .map_err(|_| "invalid_proof_type")?;
    if bytes.len() > PROOF_MAX_BYTES {
        return Err("proof_too_large");
    }
    Ok(DataProof {
        mime,
        ext,
        bytes: Bytes::from(bytes),
    })
}

/// Creates a request, storing a `proofFile` data URL first when one is sent.
///
/// Mirrors the order of the Next.js routes: body checks (and, for tabungan,
/// the balance check) come first; then the proof is checked and stored; then
/// the row is written. Without a data URL this is a single call.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `op` - `leave.create` or `tabungan.create`.
/// * `bucket` - Bucket the data-URL proof goes to.
/// * `body` - The parsed request body.
///
/// # Returns
///
/// The Next.js answer: `{ ok, request }`, or an error code.
async fn create_with_proof(state: &AppState, caller: &Caller, op: &str, bucket: &str, body: Value) -> Response {
    let Value::Object(mut fields) = body else {
        return answer(state, caller, op, &body).await;
    };
    // Flags of the database function, never taken from the browser.
    fields.remove("_check");
    let leave = op == "leave.create";
    if !leave {
        // The tabungan route never took a storage path: only the data URL below sets one.
        fields.remove("proofPath");
    }
    let file = fields.remove("proofFile");
    // The leave route prefers an uploaded path over a data URL.
    let file = file.filter(|f| truthy(Some(f)) && !(leave && truthy(fields.get("proofPath"))));
    let Some(file) = file else {
        return answer(state, caller, op, &Value::Object(fields)).await;
    };

    let mut check = fields.clone();
    check.insert("_check".to_owned(), Value::Bool(true));
    match run(state, caller, op, &Value::Object(check)).await {
        Ok((status, body)) if !status.is_success() => return reply(status, body),
        Ok(_) => {}
        Err(failure) => return fail(failure),
    }
    let proof = match data_proof(&file) {
        Ok(proof) => proof,
        Err(code) => return error(StatusCode::BAD_REQUEST, code),
    };
    let Some(session) = caller.0.as_ref() else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized");
    };
    let folder = match fields.get("employeeId") {
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
        None => String::new(),
    };
    let path = format!("{folder}/{}.{}", Uuid::new_v4(), proof.ext);
    if let Err(failure) = state
        .storage
        .upload(&session.access_token, bucket, &path, proof.mime, proof.bytes, false)
        .await
    {
        tracing::warn!(%failure, %bucket, "proof not stored");
        return error(StatusCode::FORBIDDEN, "proof_upload_failed");
    }
    fields.insert("proofPath".to_owned(), Value::String(path));
    answer(state, caller, op, &Value::Object(fields)).await
}

/// `POST /api/leave`: `{ employeeId, type, startDate, endDate, reason?, proofPath? | proofFile? }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (RLS: the employee, or HR for anyone).
/// * `body` - The raw body.
///
/// # Returns
///
/// `{ ok, request }`, or an error code.
async fn create(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    match parse(&body) {
        Ok(body) => create_with_proof(&state, &caller, "leave.create", LEAVE_PROOFS, body).await,
        Err(response) => response,
    }
}

/// `PUT /api/leave`: `{ id, type, startDate, endDate, reason?, proofPath? }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (only the requester).
/// * `body` - The raw body.
///
/// # Returns
///
/// `{ ok, request }`, or an error code.
async fn revise(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    match parse(&body) {
        Ok(body) => answer(&state, &caller, "leave.revise", &body).await,
        Err(response) => response,
    }
}

/// `PATCH /api/leave`: `{ id, action: "approve" | "reject" | "reset", reason? }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR, or the requester's direct atasan).
/// * `body` - The raw body.
///
/// # Returns
///
/// `{ ok, request }`, or an error code.
async fn decide(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    match parse(&body) {
        Ok(body) => answer(&state, &caller, "leave.decide", &body).await,
        Err(response) => response,
    }
}

/// Query of [`proof`].
#[derive(Deserialize)]
struct ProofQuery {
    /// Proof path inside the bucket.
    path: Option<String>,
}

/// Whether `path` is a leave proof path the app could have written.
///
/// # Arguments
///
/// * `path` - Object path from the query string.
///
/// # Returns
///
/// `true` for `<employee id>/<uuid>.<ext>`.
fn valid_proof_path(path: &str) -> bool {
    storage::bucket(LEAVE_PROOFS).is_some_and(|bucket| bucket.valid_path(path))
}

/// `GET /api/leave/proof?path=`: opens a proof file.
///
/// Storage policies decide: the owner, HR/admin and the requester's atasan may read it.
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
async fn proof(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<ProofQuery>,
) -> Response {
    open_signed(&state, &caller, LEAVE_PROOFS, query.path.as_deref(), valid_proof_path).await
}

/// `POST /api/tabungan`: `{ employeeId, kind, eventDate, days?, reason?, proofFile? }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (RLS: the employee, or HR for anyone).
/// * `body` - The raw body.
///
/// # Returns
///
/// `{ ok, request }`, or an error code (`insufficient_balance` also carries `balance`).
async fn tabungan_create(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    match parse(&body) {
        Ok(body) => create_with_proof(&state, &caller, "tabungan.create", TABUNGAN_PROOFS, body).await,
        Err(response) => response,
    }
}

/// `PATCH /api/tabungan`: `{ id, status, approver?, reason? }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR, or the employee's direct atasan, by RLS).
/// * `body` - The raw body.
///
/// # Returns
///
/// `{ ok, request }`, or an error code.
async fn tabungan_decide(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    match parse(&body) {
        Ok(body) => answer(&state, &caller, "tabungan.decide", &body).await,
        Err(response) => response,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Map, json};

    use super::*;

    /// Every route runs an operation that exists and goes through the right door.
    #[test]
    fn operations_exist() {
        for (name, write) in [
            ("leave.page", false),
            ("leave.create", true),
            ("leave.revise", true),
            ("leave.decide", true),
            ("tabungan.create", true),
            ("tabungan.decide", true),
        ] {
            assert!(crate::ops::find(name).is_some_and(|op| op.write == write), "{name}");
        }
    }

    /// Body fields count as present exactly when JavaScript would say so.
    #[test]
    fn truthiness_follows_javascript() {
        let fields: Map<String, Value> = serde_json::from_value(json!({
            "empty": "", "zero": 0, "no": false, "nothing": null,
            "text": "x", "one": 1, "yes": true, "list": [], "object": {}
        }))
        .unwrap_or_default();
        for key in ["empty", "zero", "no", "nothing", "missing"] {
            assert!(!truthy(fields.get(key)), "{key}");
        }
        for key in ["text", "one", "yes", "list", "object"] {
            assert!(truthy(fields.get(key)), "{key}");
        }
    }

    /// Only image and PDF data URLs of at most 5 MB are proofs.
    #[test]
    fn data_url_proofs() {
        let pdf = data_proof(&json!("data:application/pdf;base64,JVBERi0=")).map(|p| (p.mime, p.ext, p.bytes));
        assert_eq!(pdf.ok(), Some(("application/pdf", "pdf", Bytes::from_static(b"%PDF-"))));
        let unpadded = data_proof(&json!("data:image/png;base64,iVBO\nRw")).map(|p| p.bytes.len());
        assert_eq!(unpadded.ok(), Some(4));
        assert_eq!(
            data_proof(&json!("data:text/plain;base64,aGk=")).err(),
            Some("invalid_proof_type")
        );
        assert_eq!(data_proof(&json!("not a data url")).err(), Some("invalid_proof_type"));
        assert_eq!(data_proof(&json!(42)).err(), Some("invalid_proof_type"));
        let big = base64::engine::general_purpose::STANDARD.encode(vec![0_u8; PROOF_MAX_BYTES + 1]);
        assert_eq!(
            data_proof(&json!(format!("data:image/jpeg;base64,{big}"))).err(),
            Some("proof_too_large")
        );
    }

    /// The proof route only passes well-formed leave paths on to storage.
    #[test]
    fn proof_paths() {
        assert!(valid_proof_path(
            "d57e2711-10c6-4802-b217-81ee5939e5a2/0b0e1a2c-1111-4222-8333-944455556666.pdf"
        ));
        assert!(!valid_proof_path("../secret.pdf"));
        assert!(!valid_proof_path("d57e2711-10c6-4802-b217-81ee5939e5a2/a/b.pdf"));
    }
}
