//! Karyawan (employees), kontrak (contracts, contracts/doc) and foto KTP (ktp/photo).
//!
//! Not ported yet: no routes and no operations.

use axum::Router;

use crate::{ops::Op, state::AppState};

/// Operations of this module.
pub static OPS: &[Op] = &[];

/// Routes of this module, at the Next.js addresses.
///
/// # Returns
///
/// A router to merge into the API.
pub fn routes() -> Router<AppState> {
    Router::new()
}
