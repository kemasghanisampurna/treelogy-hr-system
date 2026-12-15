//! Profil, notifikasi, struktur organisasi, peran & akses, pengguna, super admin.
//!
//! The pages read one operation each (`profile.page`, `notifications.page`,
//! `org.page`, `access.page`, `super_admin.page`). The route handlers of the
//! Next.js app are kept at their addresses, with the same bodies, status codes
//! and error codes, so the copied components work unchanged. Each one runs a
//! `hris.*` function (migration 0102); a reply may carry `_status`, used as the
//! HTTP status and removed from the body.
//!
//! ```text
//! PATCH /api/notifications   mark all of the caller's notifications read
//! PATCH /api/users           { employeeId, roleId }: assign a role (access.users)
//! PATCH /api/super-admin     { id, value }: grant or revoke super admin (super admins only)
//! ```
//!
//! None of these needs the Auth Admin API: the super-admin flag lives in
//! `profiles`, written by a `SECURITY DEFINER` function behind the same check
//! the Next.js route made before using its service-role client.

use axum::{Extension, Router, extract::State, http::StatusCode, response::Response, routing::patch};
use bytes::Bytes;
use serde_json::Value;

use crate::{
    compat::{answer, error},
    ops::{Op, read, write},
    routes::Caller,
    state::AppState,
};

/// Operations of this module (migration 0102). A reply's `_status` becomes the HTTP status.
pub static OPS: &[Op] = &[
    read("profile.page", "select hris.profile_page()"),
    write("profile.set_avatar", "select hris.profile_set_avatar($1)"),
    read("notifications.page", "select hris.notifications_page()"),
    write("notifications.mark_read", "select hris.notifications_mark_read()"),
    read("org.page", "select hris.org_page()"),
    read("access.page", "select hris.access_page()"),
    write("users.assign_role", "select hris.users_assign_role($1)"),
    read("super_admin.page", "select hris.super_admin_page()"),
    write("super_admin.set", "select hris.super_admin_set($1)"),
];

/// The routes of this module; the session and CSRF layers are added by the caller.
///
/// # Returns
///
/// A router to merge into the API.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/notifications", patch(mark_read))
        .route("/api/users", patch(assign_role))
        .route("/api/super-admin", patch(super_admin))
}

/// Parses a request body the way the Next.js routes did (`await req.json()`).
///
/// # Arguments
///
/// * `body` - The raw request body.
///
/// # Returns
///
/// The JSON value, or `None` when the body is not JSON.
fn parse_json(body: &[u8]) -> Option<Value> {
    serde_json::from_slice(body).ok()
}

/// `PATCH /api/notifications`: marks all of the caller's notifications read.
///
/// Row level security limits the update to the caller's own notifications.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
///
/// # Returns
///
/// `{ ok: true }`, or `401 { error: "unauthorized" }`.
async fn mark_read(State(state): State<AppState>, Extension(caller): Extension<Caller>) -> Response {
    answer(&state, &caller, "notifications.mark_read", &Value::Null).await
}

/// `PATCH /api/users`: `{ employeeId, roleId }`, assigns a role to an employee's account.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (`access.users`).
/// * `body` - The raw JSON body.
///
/// # Returns
///
/// `{ ok, employeeId, roleId }`, or one of the Next.js error codes:
/// `invalid_json`, `employee_and_role_required`, `unknown_role` (400),
/// `forbidden_or_failed` (403), `no_account` (404).
async fn assign_role(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    let Some(args) = parse_json(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };
    answer(&state, &caller, "users.assign_role", &args).await
}

/// `PATCH /api/super-admin`: `{ id, value }`, grants or revokes super-admin access.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller (a super admin).
/// * `body` - The raw JSON body.
///
/// # Returns
///
/// `{ ok, id, isSuperAdmin }`, or one of the Next.js error codes:
/// `invalid_json`, `invalid_input`, `root_locked` (400), `forbidden` (403), `not_found` (404).
async fn super_admin(State(state): State<AppState>, Extension(caller): Extension<Caller>, body: Bytes) -> Response {
    let Some(args) = parse_json(&body) else {
        return error(StatusCode::BAD_REQUEST, "invalid_json");
    };
    answer(&state, &caller, "super_admin.set", &args).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every page and route runs an operation that exists and goes through the right door.
    #[test]
    fn operations_exist() {
        for (name, write) in [
            ("profile.page", false),
            ("profile.set_avatar", true),
            ("notifications.page", false),
            ("notifications.mark_read", true),
            ("org.page", false),
            ("access.page", false),
            ("users.assign_role", true),
            ("super_admin.page", false),
            ("super_admin.set", true),
        ] {
            assert!(crate::ops::find(name).is_some_and(|op| op.write == write), "{name}");
        }
    }

    /// A body that is not JSON is told apart from one that is, as `await req.json()` did.
    #[test]
    fn bodies_parse_like_next() {
        assert!(parse_json(b"{\"id\":\"x\",\"value\":true}").is_some());
        assert!(parse_json(b"null").is_some());
        assert!(parse_json(b"").is_none());
        assert!(parse_json(b"{not json").is_none());
    }
}
