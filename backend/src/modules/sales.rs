//! Receipt sales and WA blast (Blast WA), at the addresses and with the answers
//! of the Next.js app. (Pelanggan Eligible and Review Marketplace were dropped
//! from this app on 14 Dec 2026.)
//!
//! The components are copied from the Next.js app unchanged, so every route
//! keeps its Next.js URL, body, status codes and `{ "error": "<code>" }`.
//! Database work runs as the caller through `hris.*` functions (migration
//! 0106); calls to outside services (Shopify Admin API, Qontak, the
//! omnichannel VPS) are made here, with the
//! secrets read from the environment at call time under the Next.js names.
//!
//! ```text
//! POST            /api/receipt-sales/match          match label data to Shopify orders
//! POST            /api/receipt-sales/fulfill        mark Shopify orders shipped with tracking
//! POST            /api/receipt-sales/omni-tracking  attach WhatsApp-order tracking in the omnichannel
//! POST            /api/receipt-sales/extract        server-side PDF text fallback
//! GET             /api/wa-blast/templates           Qontak templates, channel, bulk availability
//! GET|POST        /api/wa-blast/campaigns           history | create a draft
//! GET|DELETE      /api/wa-blast/campaigns/{id}      detail | cancel
//! POST            /api/wa-blast/campaigns/{id}/send   start
//! POST            /api/wa-blast/campaigns/{id}/retry  re-queue failed recipients
//! ```

mod common;
mod receipt;
mod sha256;
mod wa;

use axum::Router;

use crate::{
    ops::{Op, read, write},
    state::AppState,
};

/// Operations of this module (migration 0106). A reply's `_status` becomes the HTTP status.
pub static OPS: &[Op] = &[
    read("sales.guard", "select hris.sales_guard($1)"),
    // WhatsApp blast.
    read("wa.campaigns", "select hris.wa_campaigns()"),
    read("wa.campaign", "select hris.wa_campaign($1)"),
    read("wa.omni_items", "select hris.wa_omni_items($1)"),
    write("wa.create", "select hris.wa_create($1)"),
    write("wa.cancel", "select hris.wa_cancel($1)"),
    write("wa.start", "select hris.wa_start($1)"),
    write("wa.retry", "select hris.wa_retry($1)"),
];

/// Routes of this module, at the Next.js addresses.
///
/// # Returns
///
/// A router to merge into the API.
pub fn routes() -> Router<AppState> {
    Router::new().merge(receipt::routes()).merge(wa::routes())
}

#[cfg(test)]
mod tests {
    /// Every operation the routes run exists and goes through the right door.
    #[test]
    fn operations_exist() {
        for (name, write) in [("sales.guard", false), ("wa.campaign", false), ("wa.create", true)] {
            assert!(crate::ops::find(name).is_some_and(|op| op.write == write), "{name}");
        }
    }

    /// The routers merge without overlapping or malformed paths (axum panics otherwise).
    #[test]
    fn routes_build() {
        let _router = super::routes();
    }
}
