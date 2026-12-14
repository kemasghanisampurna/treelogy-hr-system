//! Receipt sales, pelanggan eligible, ulasan marketplace (Tokopedia/Shopee) and
//! WA blast (Blast WA), at the addresses and with the answers of the Next.js app.
//!
//! The components are copied from the Next.js app unchanged, so every route
//! keeps its Next.js URL, body, status codes and `{ "error": "<code>" }`.
//! Database work runs as the caller through `hris.*` functions (migration
//! 0106); calls to outside services (Shopify Admin API, the Combined Discount
//! backend, Qontak, Tokopedia, the omnichannel VPS) are made here, with the
//! secrets read from the environment at call time under the Next.js names.
//!
//! ```text
//! POST            /api/receipt-sales/match          match label data to Shopify orders
//! POST            /api/receipt-sales/fulfill        mark Shopify orders shipped with tracking
//! POST            /api/receipt-sales/omni-tracking  attach WhatsApp-order tracking in the omnichannel
//! POST            /api/receipt-sales/extract        server-side PDF text fallback
//! GET|POST        /api/eligible-customers           state | grant one customer
//! POST            /api/eligible-customers/bulk      grant a chunk (≤10 rows)
//! POST            /api/eligible-customers/verify    re-read the discount metafield
//! GET             /api/tokopedia-reviews            state
//! POST|PATCH|DELETE /api/tokopedia-reviews/products product map
//! POST            /api/tokopedia-reviews/pull       pull Tokopedia reviews from here
//! POST|DELETE     /api/tokopedia-reviews/export     mark | unmark exported reviews
//! POST            /api/tokopedia-reviews/ingest     machine endpoint (Bearer TOKOPEDIA_INGEST_SECRET)
//! POST            /api/tokopedia-reviews/products/discover  machine endpoint (same secret)
//! GET             /api/wa-blast/templates           Qontak templates, channel, bulk availability
//! GET|POST        /api/wa-blast/campaigns           history | create a draft
//! GET|DELETE      /api/wa-blast/campaigns/{id}      detail | cancel
//! POST            /api/wa-blast/campaigns/{id}/send   start
//! POST            /api/wa-blast/campaigns/{id}/retry  re-queue failed recipients
//! ```

mod common;
mod eligible;
mod receipt;
mod reviews;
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
    // Pelanggan eligible.
    read("eligible.state", "select hris.eligible_state()"),
    read("eligible.get", "select hris.eligible_get($1)"),
    write("eligible.save", "select hris.eligible_save($1)"),
    write("eligible.record_failure", "select hris.eligible_record_failure($1)"),
    write("eligible.set_verified", "select hris.eligible_set_verified($1)"),
    // Marketplace reviews.
    read("reviews.state", "select hris.reviews_state($1)"),
    write("reviews.product_save", "select hris.reviews_product_save($1)"),
    write("reviews.product_patch", "select hris.reviews_product_patch($1)"),
    write("reviews.product_remove", "select hris.reviews_product_remove($1)"),
    write("reviews.export_mark", "select hris.reviews_export_mark($1)"),
    write("reviews.export_unmark", "select hris.reviews_export_unmark($1)"),
    write("reviews.pull_start", "select hris.reviews_pull_start($1)"),
    write("reviews.pull_store", "select hris.reviews_pull_store($1)"),
    write("reviews.pull_photos", "select hris.reviews_pull_photos($1)"),
    write("reviews.pull_close", "select hris.reviews_pull_close($1)"),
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
    Router::new()
        .merge(receipt::routes())
        .merge(eligible::routes())
        .merge(reviews::routes())
        .merge(wa::routes())
}

#[cfg(test)]
mod tests {
    /// Every operation the routes run exists and goes through the right door.
    #[test]
    fn operations_exist() {
        for (name, write) in [
            ("sales.guard", false),
            ("eligible.state", false),
            ("eligible.save", true),
            ("reviews.state", false),
            ("reviews.pull_start", true),
            ("wa.campaign", false),
            ("wa.create", true),
        ] {
            assert!(crate::ops::find(name).is_some_and(|op| op.write == write), "{name}");
        }
    }

    /// The four routers merge without overlapping or malformed paths (axum panics otherwise).
    #[test]
    fn routes_build() {
        let _router = super::routes();
    }
}
