//! Payroll and KPI, at the addresses and with the answers of the Next.js app.
//!
//! The payroll components are copied from the Next.js app unchanged; they call
//! its route handler and read the status and `{ "error": "<code>" }` body, so
//! this route keeps the Next.js URL, bodies and status codes. Each request runs
//! a `hris.*` function (migration 0104); a reply may carry `_status`, used as
//! the HTTP status and removed from the body.
//!
//! ```text
//! POST  /api/payroll   { period }          create (or return) the run of a period
//! PATCH /api/payroll   { id, status }      move a run through draft → approved → paid
//! ```
//!
//! The pages read `payroll.page`, `payroll.payslip` and `kpi.page`. Payslips are
//! computed in the database from attendance, approved overtime and approved
//! unpaid leave, exactly as `buildPayslip()` of the Next.js app.

use axum::{Extension, Router, extract::State, http::StatusCode, response::Response, routing::post};
use bytes::Bytes;
use serde_json::Value;

use crate::{
    compat::{answer, error},
    ops::{Op, read, write},
    routes::Caller,
    state::AppState,
};

/// Operations of this module (migration 0104). A reply's `_status` becomes the HTTP status.
pub static OPS: &[Op] = &[
    read("payroll.page", "select hris.payroll_page()"),
    read("payroll.payslip", "select hris.payslip_page($1)"),
    write("payroll.create", "select hris.payroll_create($1)"),
    write("payroll.advance", "select hris.payroll_advance($1)"),
    read("kpi.page", "select hris.kpi_page()"),
];

/// Statuses a payroll run may be moved to (`PayrollStatus` of the Next.js app).
const STATUSES: [&str; 4] = ["draft", "processing", "approved", "paid"];

/// The payroll routes; the session and CSRF layers are added by the caller.
///
/// # Returns
///
/// A router to merge into the API.
pub fn routes() -> Router<AppState> {
    Router::new().route("/api/payroll", post(create).patch(advance))
}

/// Reads a JSON body the way `req.json()` does: whatever the content type.
///
/// # Arguments
///
/// * `body` - The raw request body.
///
/// # Returns
///
/// The parsed value, or the Next.js `invalid_json` answer.
fn parse(body: &[u8]) -> Result<Value, Response> {
    serde_json::from_slice(body).map_err(|_| error(StatusCode::BAD_REQUEST, "invalid_json"))
}

/// Whether a value is a `YYYY-MM` period (`PERIOD_RE` of the Next.js route).
///
/// # Arguments
///
/// * `period` - The candidate.
///
/// # Returns
///
/// `true` for a four-digit year, a dash and a month from 01 to 12.
fn valid_period(period: &str) -> bool {
    let bytes = period.as_bytes();
    bytes.len() == 7
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && matches!((bytes[5], bytes[6]), (b'0', b'1'..=b'9') | (b'1', b'0'..=b'2'))
}

/// Whether a JSON value is "truthy" in JavaScript terms (`!body.id` of the Next.js route).
///
/// # Arguments
///
/// * `value` - The value, when present.
///
/// # Returns
///
/// `false` for a missing value, `null`, `false`, `0` and `""`.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// The request checks of `POST /api/payroll`, in the Next.js order (before the session).
///
/// # Arguments
///
/// * `body` - The parsed body.
///
/// # Returns
///
/// The error code, when the body is refused.
fn check_create(body: &Value) -> Option<&'static str> {
    let period = body.get("period").and_then(Value::as_str).unwrap_or_default();
    (!valid_period(period)).then_some("invalid_period")
}

/// The request checks of `PATCH /api/payroll`, in the Next.js order (before the session).
///
/// # Arguments
///
/// * `body` - The parsed body.
///
/// # Returns
///
/// The error code, when the body is refused.
fn check_advance(body: &Value) -> Option<&'static str> {
    if !truthy(body.get("id")) {
        return Some("id_required");
    }
    let status = body.get("status").and_then(Value::as_str);
    (!status.is_some_and(|s| STATUSES.contains(&s))).then_some("invalid_status")
}

/// `POST /api/payroll`: `{ period }`.
///
/// Idempotent: a period has at most one run, and an existing one is returned.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR or `payroll.process`, by RLS).
/// * `body` - The raw body.
///
/// # Returns
///
/// `{ ok, run }`, or an error code (`invalid_json`, `invalid_period`, `forbidden_or_failed`).
async fn create(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    let body = match parse(&body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    if let Some(code) = check_create(&body) {
        return error(StatusCode::BAD_REQUEST, code);
    }
    answer(&state, &caller, "payroll.create", &body).await
}

/// `PATCH /api/payroll`: `{ id, status }`; `paid` stamps `paidAt`, anything else clears it.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (HR or `payroll.process`, by RLS).
/// * `body` - The raw body.
///
/// # Returns
///
/// `{ ok, run }`, or an error code (`invalid_json`, `id_required`, `invalid_status`, `forbidden_or_failed`).
async fn advance(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    let body = match parse(&body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    if let Some(code) = check_advance(&body) {
        return error(StatusCode::BAD_REQUEST, code);
    }
    answer(&state, &caller, "payroll.advance", &body).await
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// Periods are checked as the Next.js `PERIOD_RE` does.
    #[test]
    fn periods_follow_the_next_rule() {
        for ok in ["2026-01", "2026-09", "2026-10", "2026-12", "0000-05"] {
            assert!(valid_period(ok), "{ok}");
        }
        for bad in [
            "2026-00", "2026-13", "2026-1", "26-01", "2026_01", "2026-011", "", "abcd-01",
        ] {
            assert!(!valid_period(bad), "{bad}");
        }
    }

    /// The bodies are refused with the Next.js codes, in the Next.js order.
    #[test]
    fn bodies_are_checked_like_next() {
        assert_eq!(check_create(&json!({ "period": "2026-12" })), None);
        assert_eq!(check_create(&json!({ "period": 202_612 })), Some("invalid_period"));
        assert_eq!(check_create(&json!([])), Some("invalid_period"));

        assert_eq!(check_advance(&json!({ "status": "paid" })), Some("id_required"));
        assert_eq!(
            check_advance(&json!({ "id": "", "status": "paid" })),
            Some("id_required")
        );
        assert_eq!(
            check_advance(&json!({ "id": 0, "status": "paid" })),
            Some("id_required")
        );
        assert_eq!(
            check_advance(&json!({ "id": "x", "status": "done" })),
            Some("invalid_status")
        );
        assert_eq!(check_advance(&json!({ "id": "x" })), Some("invalid_status"));
        assert_eq!(check_advance(&json!({ "id": "x", "status": "approved" })), None);
        assert!(parse(b"{").is_err());
    }

    /// Every route and page runs an operation that exists and goes through the right door.
    #[test]
    fn operations_exist() {
        for (name, write) in [
            ("payroll.page", false),
            ("payroll.payslip", false),
            ("payroll.create", true),
            ("payroll.advance", true),
            ("kpi.page", false),
        ] {
            assert!(crate::ops::find(name).is_some_and(|op| op.write == write), "{name}");
        }
    }
}
