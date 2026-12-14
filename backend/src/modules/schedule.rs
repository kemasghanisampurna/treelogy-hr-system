//! Lembur (overtime), jadwal & shift, and hari libur (holidays), at the
//! addresses and with the answers of the Next.js app.
//!
//! The overtime, schedule and holiday components are copied from the Next.js
//! app unchanged; they call these routes and read the status and the
//! `{ "error": "<code>" }` body. Each route runs one `hris.*` function
//! (migration 0101); a reply may carry `_status`, used as the HTTP status and
//! removed from the body.
//!
//! ```text
//! POST   /api/overtime              request overtime (proofPath, or proofFile as a data URL)
//! PUT    /api/overtime              the requester fixes a pending or rejected request
//! PATCH  /api/overtime              approve / reject (reason required) / reset: atasan first, then HR
//! GET    /api/overtime/proof        ?path=  302 to a short-lived link to the proof
//! POST   /api/shifts                create a shift     PATCH same: update     DELETE same: delete
//! POST   /api/shifts/assignments    set or clear one employee's shift for one date
//! POST   /api/schedule/templates    create a template  PATCH same: update     DELETE same: delete
//! PATCH  /api/schedule/employee     apply a template to many, or set one custom schedule
//! POST   /api/employees/hours       HR sets an employee's work hours
//! POST   /api/holidays              add a holiday      DELETE same: remove it
//! ```

use std::collections::HashMap;

use axum::{
    Extension, Router,
    extract::{Query, State},
    http::StatusCode,
    response::Response,
    routing::{get, patch, post},
};
use base64::Engine as _;
use bytes::Bytes;
use serde_json::{Map, Value};

use crate::{
    compat::{answer, error, open_signed},
    ops::{Op, read, write},
    routes::Caller,
    state::AppState,
    storage,
};

/// Bucket of the overtime proofs (folder = employee id).
const PROOFS: &str = "overtime-proofs";

/// Largest proof the `proofFile` fallback accepts, as in the Next.js route.
const PROOF_MAX_BYTES: usize = 5 * 1024 * 1024;

/// Content types the `proofFile` fallback accepts, with the stored extension.
const PROOF_TYPES: &[(&str, &str)] = &[
    ("image/jpeg", "jpg"),
    ("image/png", "png"),
    ("image/webp", "webp"),
    ("image/heic", "heic"),
    ("application/pdf", "pdf"),
];

/// Operations of this module (migration 0101). A reply's `_status` becomes the HTTP status.
pub static OPS: &[Op] = &[
    read("overtime.page", "select hris.overtime_page()"),
    write("overtime.create", "select hris.overtime_create($1)"),
    write("overtime.revise", "select hris.overtime_revise($1)"),
    write("overtime.decide", "select hris.overtime_decide($1)"),
    read("schedule.page", "select hris.schedule_page()"),
    write("schedule.shift_create", "select hris.shift_create($1)"),
    write("schedule.shift_update", "select hris.shift_update($1)"),
    write("schedule.shift_delete", "select hris.shift_delete($1)"),
    write("schedule.shift_assign", "select hris.shift_assign($1)"),
    write("schedule.template_create", "select hris.schedule_template_create($1)"),
    write("schedule.template_update", "select hris.schedule_template_update($1)"),
    write("schedule.template_delete", "select hris.schedule_template_delete($1)"),
    write("schedule.employee_set", "select hris.schedule_employee_set($1)"),
    write("schedule.hours_set", "select hris.employee_hours_set($1)"),
    read("holidays.page", "select hris.holidays_page()"),
    write("holidays.create", "select hris.holiday_create($1)"),
    write("holidays.delete", "select hris.holiday_delete($1)"),
];

/// The overtime, schedule and holiday routes; the session and CSRF layers are added by the caller.
///
/// # Returns
///
/// A router to merge into the API.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/overtime",
            post(overtime_create).put(overtime_revise).patch(overtime_decide),
        )
        .route("/api/overtime/proof", get(overtime_proof))
        .route(
            "/api/shifts",
            post(shift_create).patch(shift_update).delete(shift_delete),
        )
        .route("/api/shifts/assignments", post(shift_assign))
        .route(
            "/api/schedule/templates",
            post(template_create).patch(template_update).delete(template_delete),
        )
        .route("/api/schedule/employee", patch(schedule_employee))
        .route("/api/employees/hours", post(employee_hours))
        .route("/api/holidays", post(holiday_create).delete(holiday_delete))
}

/// Reads a JSON body the way the Next.js routes did (`await req.json()`).
///
/// # Arguments
///
/// * `raw` - The request body.
///
/// # Returns
///
/// The value.
///
/// # Errors
///
/// Returns the `400 invalid_json` response when the body is not JSON.
fn parse(raw: &Bytes) -> Result<Value, Response> {
    serde_json::from_slice(raw).map_err(|_| error(StatusCode::BAD_REQUEST, "invalid_json"))
}

/// Parses the body and runs an operation with it.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `name` - Operation name.
/// * `raw` - The request body.
///
/// # Returns
///
/// The operation's answer, or `400 invalid_json`.
async fn with_body(state: &AppState, caller: &Caller, name: &str, raw: &Bytes) -> Response {
    match parse(raw) {
        Ok(body) => answer(state, caller, name, &body).await,
        Err(response) => response,
    }
}

/// Whether `value` is a `YYYY-MM-DD` string (the `ISO_DATE` regex of the Next.js routes).
///
/// # Arguments
///
/// * `value` - A body field.
///
/// # Returns
///
/// `true` when it has that shape.
fn is_iso_date(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|s| {
        s.len() == 10
            && s.bytes().enumerate().all(|(i, b)| match i {
                4 | 7 => b == b'-',
                _ => b.is_ascii_digit(),
            })
    })
}

/// Minutes since midnight of an `HH:MM` string, 00:00–23:59 (the HHMM regex of the Next.js routes).
///
/// # Arguments
///
/// * `value` - A body field.
///
/// # Returns
///
/// The minutes, or `None` when the value is not such a time.
fn hhmm(value: Option<&Value>) -> Option<u32> {
    let s = value?.as_str()?;
    let (h, m) = s.split_once(':')?;
    if h.len() != 2 || m.len() != 2 || !h.bytes().chain(m.bytes()).all(|b| b.is_ascii_digit()) {
        return None;
    }
    let (h, m) = (h.parse::<u32>().ok()?, m.parse::<u32>().ok()?);
    (h < 24 && m < 60).then_some(h * 60 + m)
}

/// The checks `POST /api/overtime` makes before it touches the proof file.
///
/// Only used on the `proofFile` path, so an invalid request never uploads a
/// file; otherwise `hris.overtime_create` makes the same checks.
///
/// # Arguments
///
/// * `body` - The request body.
///
/// # Returns
///
/// The error code, or `None` when the request may go on.
fn create_error(body: &Map<String, Value>) -> Option<&'static str> {
    let present = |key: &str| match body.get(key) {
        None | Some(Value::Null | Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(_) => true,
    };
    if !present("employeeId") {
        return Some("employee_required");
    }
    if !is_iso_date(body.get("date")) {
        return Some("invalid_date");
    }
    let (Some(start), Some(end)) = (hhmm(body.get("startTime")), hhmm(body.get("endTime"))) else {
        return Some("invalid_time");
    };
    (end <= start).then_some("end_before_start")
}

/// Decodes a proof sent as a data URL (`data:<mime>;base64,<data>`).
///
/// # Arguments
///
/// * `data_url` - The `proofFile` field.
///
/// # Returns
///
/// The content type, stored extension and bytes.
///
/// # Errors
///
/// Returns `invalid_proof_type` or `proof_too_large`, as the Next.js route did.
fn decode_proof(data_url: &str) -> Result<(&'static str, &'static str, Bytes), &'static str> {
    let (mime, encoded) = data_url
        .strip_prefix("data:")
        .and_then(|rest| rest.split_once(";base64,"))
        .filter(|(mime, encoded)| !mime.is_empty() && !mime.contains(';') && !encoded.is_empty())
        .ok_or("invalid_proof_type")?;
    let &(mime, ext) = PROOF_TYPES
        .iter()
        .find(|(t, _)| *t == mime)
        .ok_or("invalid_proof_type")?;
    let compact: String = encoded.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact)
        .map_err(|_| "invalid_proof_type")?;
    if bytes.len() > PROOF_MAX_BYTES {
        return Err("proof_too_large");
    }
    Ok((mime, ext, Bytes::from(bytes)))
}

/// `POST /api/overtime`: `{ employeeId, date, startTime, endTime, reason?, proofPath? | proofFile? }`.
///
/// The browser uploads the proof itself and sends its path. The Next.js
/// fallback, a data URL in `proofFile`, is kept: the file is stored here,
/// under the caller's own token, and its path passed on.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `raw` - The body.
///
/// # Returns
///
/// `{ ok, request }`, or an error code.
async fn overtime_create(State(state): State<AppState>, Extension(caller): Extension<Caller>, raw: Bytes) -> Response {
    let mut body = match parse(&raw) {
        Ok(body) => body,
        Err(response) => return response,
    };
    if let Some(fields) = body.as_object_mut()
        && fields
            .get("proofPath")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
        && let Some(Value::String(file)) = fields.remove("proofFile")
        && !file.is_empty()
    {
        if let Some(code) = create_error(fields) {
            return error(StatusCode::BAD_REQUEST, code);
        }
        let (mime, ext, bytes) = match decode_proof(&file) {
            Ok(proof) => proof,
            Err(code) => return error(StatusCode::BAD_REQUEST, code),
        };
        let Some(session) = caller.0.as_ref() else {
            return error(StatusCode::UNAUTHORIZED, "unauthorized");
        };
        let folder = fields.get("employeeId").and_then(Value::as_str).unwrap_or_default();
        if !storage::bucket(PROOFS).is_some_and(|b| b.valid_folder(folder)) {
            return error(StatusCode::FORBIDDEN, "proof_upload_failed");
        }
        let path = format!("{folder}/{}.{ext}", uuid::Uuid::new_v4());
        if let Err(failure) = state
            .storage
            .upload(&session.access_token, PROOFS, &path, mime, bytes, false)
            .await
        {
            tracing::warn!(%failure, "overtime proof not stored");
            return error(StatusCode::FORBIDDEN, "proof_upload_failed");
        }
        fields.insert("proofPath".to_owned(), Value::String(path));
    }
    answer(&state, &caller, "overtime.create", &body).await
}

/// `PUT /api/overtime`: `{ id, date, startTime, endTime, reason?, proofPath? }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (the requester, by the revision rule).
/// * `raw` - The body.
///
/// # Returns
///
/// `{ ok, request }`, or an error code.
async fn overtime_revise(State(state): State<AppState>, Extension(caller): Extension<Caller>, raw: Bytes) -> Response {
    with_body(&state, &caller, "overtime.revise", &raw).await
}

/// `PATCH /api/overtime`: `{ id, action: "approve" | "reject" | "reset", reason? }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (the atasan or HR).
/// * `raw` - The body.
///
/// # Returns
///
/// `{ ok, request }`, or an error code.
async fn overtime_decide(State(state): State<AppState>, Extension(caller): Extension<Caller>, raw: Bytes) -> Response {
    with_body(&state, &caller, "overtime.decide", &raw).await
}

/// `GET /api/overtime/proof?path=`: opens a proof.
///
/// Storage policies decide: the owner, HR and the atasan may read it.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
/// * `query` - `path`.
///
/// # Returns
///
/// A redirect to a short-lived link, or an error code.
async fn overtime_proof(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    open_signed(&state, &caller, PROOFS, query.get("path").map(String::as_str), |path| {
        storage::bucket(PROOFS).is_some_and(|b| b.valid_path(path))
    })
    .await
}

/// `POST /api/shifts`: `{ name, team, startTime, endTime, breakMinutes?, overtimeAfter, color? }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR or `shifts.manage`, by RLS).
/// * `raw` - The body.
///
/// # Returns
///
/// `{ ok, shift }`, or an error code.
async fn shift_create(State(state): State<AppState>, Extension(caller): Extension<Caller>, raw: Bytes) -> Response {
    with_body(&state, &caller, "schedule.shift_create", &raw).await
}

/// `PATCH /api/shifts`: `{ id, …fields to change }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR or `shifts.manage`, by RLS).
/// * `raw` - The body.
///
/// # Returns
///
/// `{ ok, shift }`, or an error code.
async fn shift_update(State(state): State<AppState>, Extension(caller): Extension<Caller>, raw: Bytes) -> Response {
    with_body(&state, &caller, "schedule.shift_update", &raw).await
}

/// `DELETE /api/shifts`: `{ id }` (its assignments go with it).
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR or `shifts.manage`, by RLS).
/// * `raw` - The body.
///
/// # Returns
///
/// `{ ok }`, or an error code.
async fn shift_delete(State(state): State<AppState>, Extension(caller): Extension<Caller>, raw: Bytes) -> Response {
    with_body(&state, &caller, "schedule.shift_delete", &raw).await
}

/// `POST /api/shifts/assignments`: `{ employeeId, date, shiftId? }`; no shift clears the day.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR or `shifts.manage`, by RLS).
/// * `raw` - The body.
///
/// # Returns
///
/// `{ ok, assignment }` (`null` when cleared), or an error code.
async fn shift_assign(State(state): State<AppState>, Extension(caller): Extension<Caller>, raw: Bytes) -> Response {
    with_body(&state, &caller, "schedule.shift_assign", &raw).await
}

/// `POST /api/schedule/templates`: `{ name, workDays, workStart, workEnd }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR or `shifts.manage`, by RLS).
/// * `raw` - The body.
///
/// # Returns
///
/// `{ ok, template }`, or an error code.
async fn template_create(State(state): State<AppState>, Extension(caller): Extension<Caller>, raw: Bytes) -> Response {
    with_body(&state, &caller, "schedule.template_create", &raw).await
}

/// `PATCH /api/schedule/templates`: `{ id, …fields to change }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR or `shifts.manage`, by RLS).
/// * `raw` - The body.
///
/// # Returns
///
/// `{ ok, template }`, or an error code.
async fn template_update(State(state): State<AppState>, Extension(caller): Extension<Caller>, raw: Bytes) -> Response {
    with_body(&state, &caller, "schedule.template_update", &raw).await
}

/// `DELETE /api/schedule/templates`: `{ id }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR or `shifts.manage`, by RLS).
/// * `raw` - The body.
///
/// # Returns
///
/// `{ ok }`, or an error code.
async fn template_delete(State(state): State<AppState>, Extension(caller): Extension<Caller>, raw: Bytes) -> Response {
    with_body(&state, &caller, "schedule.template_delete", &raw).await
}

/// `PATCH /api/schedule/employee`: `{ templateId, employeeIds }` or `{ employeeId, workDays, workStart, workEnd }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR, by RLS on employees).
/// * `raw` - The body.
///
/// # Returns
///
/// `{ ok, applied? }`, or an error code.
async fn schedule_employee(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    raw: Bytes,
) -> Response {
    with_body(&state, &caller, "schedule.employee_set", &raw).await
}

/// `POST /api/employees/hours`: `{ id, workStart, workEnd }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR, by RLS on employees).
/// * `raw` - The body.
///
/// # Returns
///
/// `{ ok, id, workStart, workEnd }`, or an error code.
async fn employee_hours(State(state): State<AppState>, Extension(caller): Extension<Caller>, raw: Bytes) -> Response {
    with_body(&state, &caller, "schedule.hours_set", &raw).await
}

/// `POST /api/holidays`: `{ date, name, type, religion? }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR or `shifts.manage`, by RLS).
/// * `raw` - The body.
///
/// # Returns
///
/// `{ ok, holiday }`, or an error code.
async fn holiday_create(State(state): State<AppState>, Extension(caller): Extension<Caller>, raw: Bytes) -> Response {
    with_body(&state, &caller, "holidays.create", &raw).await
}

/// `DELETE /api/holidays`: `{ id }`.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR or `shifts.manage`, by RLS).
/// * `raw` - The body.
///
/// # Returns
///
/// `{ ok }`, or an error code.
async fn holiday_delete(State(state): State<AppState>, Extension(caller): Extension<Caller>, raw: Bytes) -> Response {
    with_body(&state, &caller, "holidays.delete", &raw).await
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// The pre-upload checks answer like the Next.js route, in the same order.
    #[test]
    fn create_checks_match_next() {
        let check = |body: Value| create_error(body.as_object().expect("object"));
        assert_eq!(check(json!({})), Some("employee_required"));
        assert_eq!(check(json!({ "employeeId": "" })), Some("employee_required"));
        assert_eq!(
            check(json!({ "employeeId": "e", "date": "10-12-2026" })),
            Some("invalid_date")
        );
        let base = |start: &str, end: &str| json!({ "employeeId": "e", "date": "2026-12-10", "startTime": start, "endTime": end });
        assert_eq!(check(base("24:00", "25:00")), Some("invalid_time"));
        assert_eq!(check(base("7:00", "18:00")), Some("invalid_time"));
        assert_eq!(check(base("18:00", "18:00")), Some("end_before_start"));
        assert_eq!(check(base("17:00", "19:30")), None);
    }

    /// Only known types of a well-formed data URL become a proof.
    #[test]
    fn proof_data_urls() {
        let (mime, ext, bytes) = decode_proof("data:application/pdf;base64,JVBERi0=").expect("pdf");
        assert_eq!((mime, ext, &bytes[..]), ("application/pdf", "pdf", &b"%PDF-"[..]));
        assert_eq!(
            decode_proof("data:text/plain;base64,aGk=").err(),
            Some("invalid_proof_type")
        );
        assert_eq!(decode_proof("not a data url").err(), Some("invalid_proof_type"));
        assert_eq!(
            decode_proof("data:image/png;base64,!!!").err(),
            Some("invalid_proof_type")
        );
    }

    /// The routes build: no address is registered twice for one method.
    #[test]
    fn routes_build() {
        let _ = routes();
    }

    /// Every route runs an operation that exists and goes through the right door.
    #[test]
    fn operations_exist() {
        for (name, write) in [
            ("overtime.page", false),
            ("overtime.create", true),
            ("overtime.revise", true),
            ("overtime.decide", true),
            ("schedule.page", false),
            ("schedule.shift_create", true),
            ("schedule.shift_update", true),
            ("schedule.shift_delete", true),
            ("schedule.shift_assign", true),
            ("schedule.template_create", true),
            ("schedule.template_update", true),
            ("schedule.template_delete", true),
            ("schedule.employee_set", true),
            ("schedule.hours_set", true),
            ("holidays.page", false),
            ("holidays.create", true),
            ("holidays.delete", true),
        ] {
            assert!(crate::ops::find(name).is_some_and(|op| op.write == write), "{name}");
        }
    }
}
