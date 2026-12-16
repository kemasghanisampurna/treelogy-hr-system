//! The ported modules of the Next.js app.
//!
//! Each module is one file with its operations (`OPS`) and its routes
//! (`routes()`), which answer at the Next.js addresses so the copied
//! components work unchanged (see `crate::compat`). Adding a module means one
//! line in each list below; everything else stays in the module's own file.

use axum::Router;

use crate::{ops::Op, state::AppState};

pub mod attendance;
pub mod docs;
pub mod employees;
pub mod leave;
pub mod payments;
pub mod payroll;
pub mod people;
pub mod platform;
pub mod purchasing;
pub mod sales;
pub mod schedule;

/// Every module's operation table.
pub static OPS: &[&[Op]] = &[
    attendance::OPS,
    docs::OPS,
    employees::OPS,
    leave::OPS,
    payments::OPS,
    payroll::OPS,
    people::OPS,
    platform::OPS,
    purchasing::OPS,
    sales::OPS,
    schedule::OPS,
];

/// Every module's routes.
///
/// # Returns
///
/// One router to merge into the API (inside the session and CSRF layers).
pub fn routes() -> Router<AppState> {
    Router::new()
        .merge(attendance::routes())
        .merge(docs::routes())
        .merge(employees::routes())
        .merge(leave::routes())
        .merge(payments::routes())
        .merge(payroll::routes())
        .merge(people::routes())
        .merge(platform::routes())
        .merge(purchasing::routes())
        .merge(sales::routes())
        .merge(schedule::routes())
}
