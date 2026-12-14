-- Pelanggan Eligible and Review Marketplace are dropped from the Astro + Rust
-- app (14 Dec 2026): the hris.* functions of migration 0106 that only those
-- two menus used go. Their tables (eligible_customers, marketplace_review_*)
-- and data are NOT touched: the Next.js app still has both menus.
-- Function only; restore by re-running the matching parts of 0106.

drop function if exists
  hris.eligible_get(jsonb),
  hris.eligible_json(public.eligible_customers),
  hris.eligible_record_failure(jsonb),
  hris.eligible_save(jsonb),
  hris.eligible_set_verified(jsonb),
  hris.eligible_state(),
  hris.reviews_close_impl(uuid, jsonb),
  hris.reviews_export_mark(jsonb),
  hris.reviews_export_unmark(jsonb),
  hris.reviews_gate(text, numeric),
  hris.reviews_job(jsonb),
  hris.reviews_photos_impl(text, jsonb),
  hris.reviews_product_patch(jsonb),
  hris.reviews_product_remove(jsonb),
  hris.reviews_product_save(jsonb),
  hris.reviews_pull_close(jsonb),
  hris.reviews_pull_photos(jsonb),
  hris.reviews_pull_start(jsonb),
  hris.reviews_pull_store(jsonb),
  hris.reviews_run_json(public.marketplace_review_runs),
  hris.reviews_run_start_impl(text, boolean, boolean, numeric, uuid, text),
  hris.reviews_state(jsonb),
  hris.reviews_store_impl(text, uuid, jsonb),
  hris.reviews_valid_product(text, text);
