//! Dashboard, nav counts, web push, lupa kata sandi and the scheduled jobs.
//!
//! Everything a page reads runs as the caller through `hris.*` functions
//! (migration 0107). Paths without a user (the forgot-password flow, the
//! scheduled jobs, the push sender) use system calls to SECURITY DEFINER
//! functions granted to `hris_app` only, which refuse any other caller
//! (`hris.job_guard`).
//!
//! ```text
//! GET              /api/nav-counts           sidebar badges + unread bell count (never fails)
//! POST|DELETE      /api/push/subscribe       save | forget this device
//! POST             /api/push/send            test push to the caller's devices
//! POST             /api/auth/forgot/request  e-mail a reset code
//! POST             /api/auth/forgot/verify   check a code
//! POST             /api/auth/forgot/reset    set a new password
//! GET|POST         /api/cron/{job}           run a scheduled job now (CRON_SECRET / cron_secrets)
//! ```
//!
//! Environment (same names as the Next.js app): `NEXT_PUBLIC_VAPID_PUBLIC_KEY`,
//! `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`,
//! `SMTP_PASS`, `SMTP_FROM`, `OTP_SECRET`, `APP_ORIGIN`, `CLIENT_ID_QONTAK`,
//! `CLIENT_SECRET_QONTAK`, `CRON_SECRET`; plus `SUPABASE_SERVICE_ROLE_KEY` and `JOBS_ENABLED`
//! of the API's own configuration.

mod forgot;
mod holiday_copy;
mod jobs;
mod mail;
mod push;
mod wa;

use axum::{Extension, Router, extract::State, http::StatusCode, response::Response, routing::get};
use serde_json::json;

use crate::{
    compat::{reply, run},
    ops::{Op, read, write},
    routes::Caller,
    state::AppState,
};

/// Operations of this module (migration 0107). A reply's `_status` becomes the HTTP status.
pub static OPS: &[Op] = &[
    read("platform.dashboard_self", "select hris.dashboard_self()"),
    read("platform.dashboard_ops", "select hris.dashboard_ops()"),
    read("platform.nav_counts", "select hris.nav_counts()"),
    read("platform.push_targets", "select hris.push_own_subscriptions()"),
    write("platform.push_subscribe", "select hris.push_subscribe($1)"),
    write("platform.push_unsubscribe", "select hris.push_unsubscribe($1)"),
];

/// Routes of this module, at the Next.js addresses.
///
/// # Returns
///
/// A router to merge into the API.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/nav-counts", get(nav_counts))
        .merge(push::routes())
        .merge(forgot::routes())
        .merge(jobs::routes())
}

/// Starts draining the Blast `WhatsApp` queue now (after a campaign is sent or
/// retried), as the Next.js routes did with `after(() => runDrain(50_000))`.
///
/// # Arguments
///
/// * `state` - Shared application state.
pub fn kick_wa_blast(state: &AppState) {
    jobs::kick_wa(state);
}

/// Starts the background work: the push outbox sender (whenever VAPID keys are
/// set) and, with `JOBS_ENABLED=true`, the scheduled jobs.
///
/// # Arguments
///
/// * `state` - Shared application state.
pub fn start(state: &AppState) {
    if push::configured() {
        tokio::spawn(push::run_outbox(state.clone()));
    } else {
        tracing::info!("web push off: VAPID keys not set");
    }
    if state.config.jobs_enabled {
        tokio::spawn(jobs::run_scheduler(state.clone()));
    }
}

/// `GET /api/nav-counts`: badge counts, fetched by the shell after first paint.
///
/// Never an error: zeros when signed out or when anything fails.
///
/// # Arguments
///
/// * `state` - Shared application state.
/// * `caller` - The caller.
///
/// # Returns
///
/// `{ unread, counts: { "/leave", "/overtime", "/attendance" } }`.
async fn nav_counts(State(state): State<AppState>, Extension(caller): Extension<Caller>) -> Response {
    let empty = || reply(StatusCode::OK, json!({ "unread": 0, "counts": {} }));
    if caller.0.is_none() {
        return empty();
    }
    match run(&state, &caller, "platform.nav_counts", &json!({})).await {
        Ok((_, body)) => reply(StatusCode::OK, body),
        Err(_) => empty(),
    }
}

#[cfg(test)]
mod tests {
    /// Every operation the routes and pages run exists and goes through the right door.
    #[test]
    fn operations_exist() {
        for (name, write) in [
            ("platform.dashboard_self", false),
            ("platform.dashboard_ops", false),
            ("platform.nav_counts", false),
            ("platform.push_targets", false),
            ("platform.push_subscribe", true),
            ("platform.push_unsubscribe", true),
        ] {
            assert!(crate::ops::find(name).is_some_and(|op| op.write == write), "{name}");
        }
    }

    /// The routers merge without overlapping or malformed paths (axum panics otherwise).
    #[test]
    fn routes_build() {
        let _router = super::routes();
    }
}
