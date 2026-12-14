-- =============================================================================
-- 0106 · Sales screens for the Rust API: Receipt Sales, Pelanggan Eligible,
--        Review Marketplace (Tokopedia/Shopee), Blast WhatsApp
-- -----------------------------------------------------------------------------
-- The Rust API serves /api/receipt-sales/*, /api/eligible-customers/*,
-- /api/tokopedia-reviews/* and /api/wa-blast/* at the Next.js addresses. Calls
-- to outside services (Shopify, Combined Discount, Qontak, Tokopedia) stay in
-- Rust; everything that touches the database is one function here. A reply may
-- carry `_status`, which the API turns into the HTTP status and strips.
--
-- Functions only (no table, policy or data change), so this file may be applied
-- as is. Security:
--   • Reads, the eligible ledger, the product map and the export marks run as
--     the caller (SECURITY INVOKER): the existing RLS decides.
--   • Review runs/ledger rows and WhatsApp campaigns were written with the
--     service role in Next.js (no RLS policy lets users write them). Their
--     functions are SECURITY DEFINER and repeat the Next.js permission check
--     (`reviews.pull`, `receipt.view`) first.
--   • Machine paths (review ingest from the laptop puller, the WhatsApp queue
--     worker) have no user: `hris.reviews_job` and `hris.wa_job` are DEFINER and
--     granted to `hris_app` only (called with `state.db.system`).
-- =============================================================================

create schema if not exists hris;

-- ---- Shared --------------------------------------------------------------

-- can() of the Next.js app: the permission, or super admin (flag or root e-mail).
create or replace function hris.sales_can(p_perm text) returns boolean
language sql stable set search_path = '' as $$
  select public.has_perm(p_perm)
      or lower(coalesce(auth.jwt() ->> 'email', '')) = 'kemasghani123@gmail.com';
$$;

-- The route guard: 401 without a session, 403 without the permission; else who is calling.
create or replace function hris.sales_guard(p jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
begin
  if auth.uid() is null then
    return jsonb_build_object('_status', 401, 'error', 'unauthorized');
  end if;
  if not hris.sales_can(coalesce(p ->> 'perm', '')) then
    return jsonb_build_object('_status', 403, 'error', 'forbidden');
  end if;
  return jsonb_build_object('id', auth.uid(), 'name', hris.my_name(), 'email', coalesce(auth.jwt() ->> 'email', ''));
end $$;

-- new Date(x).toISOString()
create or replace function hris.sales_iso(p timestamptz) returns text
language sql immutable set search_path = '' as $$
  select to_char(p at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
$$;

-- ---- Pelanggan eligible ----------------------------------------------------

-- mapEligibleRow() of src/lib/eligible-customers/map.ts.
create or replace function hris.eligible_json(r public.eligible_customers) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'email', r.email,
    'firstName', coalesce(r.first_name, ''),
    'lastName', coalesce(r.last_name, ''),
    'tags', to_jsonb(coalesce(r.tags, '{}')),
    'shopifyCustomerId', r.shopify_customer_id,
    'createdInShopify', r.created_in_shopify,
    'seedStatus', coalesce(r.seed_status, 'pending'),
    'seedFirstPurchaseAt', r.seed_first_purchase_at,
    'seedCampaigns', (
      select coalesce(jsonb_agg(jsonb_build_object('key', c ->> 'key', 'qualifiedAt', coalesce(c ->> 'qualifiedAt', ''))), '[]')
        from jsonb_array_elements(case when jsonb_typeof(r.seed_campaigns) = 'array' then r.seed_campaigns else '[]' end) c
       where jsonb_typeof(c -> 'key') = 'string'),
    'seedError', r.seed_error,
    'seedErrorDetail', r.seed_error_detail,
    'seedDate', r.seed_date,
    'source', case when r.source = 'import' then 'import' else 'manual' end,
    'metafield', case when jsonb_typeof(r.metafield_state) = 'object' then jsonb_build_object(
        'exists', coalesce(r.metafield_state -> 'exists' = 'true'::jsonb, false),
        'firstPurchaseAt', case when jsonb_typeof(r.metafield_state -> 'firstPurchaseAt') = 'string'
                                then r.metafield_state -> 'firstPurchaseAt' else 'null'::jsonb end,
        'campaigns', (
          select coalesce(jsonb_agg(jsonb_build_object(
                   'key', c ->> 'key',
                   'qualifiedAt', case when jsonb_typeof(c -> 'qualifiedAt') = 'string' then c -> 'qualifiedAt' else 'null'::jsonb end,
                   'uses', case when jsonb_typeof(c -> 'uses') = 'number' then c -> 'uses'
                                when c ->> 'uses' ~ '^\s*-?\d+(\.\d+)?\s*$' then to_jsonb((c ->> 'uses')::numeric)
                                else '0'::jsonb end)), '[]')
            from jsonb_array_elements(case when jsonb_typeof(r.metafield_state -> 'campaigns') = 'array'
                                           then r.metafield_state -> 'campaigns' else '[]' end) c
           where jsonb_typeof(c -> 'key') = 'string'),
        'updatedAt', case when jsonb_typeof(r.metafield_state -> 'updatedAt') = 'string'
                          then r.metafield_state -> 'updatedAt' else 'null'::jsonb end)
      else null end,
    'verifiedAt', r.verified_at,
    'grantedByName', r.granted_by_name,
    'grantedAt', r.granted_at,
    'lastAttemptAt', coalesce(r.last_attempt_at, r.granted_at)
  );
$$;

-- GET /api/eligible-customers (the ledger; the API adds the readiness flags).
create or replace function hris.eligible_state() returns jsonb
language plpgsql stable set search_path = '' as $$
begin
  if not hris.sales_can('customers.view') then
    return jsonb_build_object('_status', 403, 'error', 'forbidden');
  end if;
  return jsonb_build_object('customers', coalesce((
    select jsonb_agg(hris.eligible_json(x) order by x.granted_at desc)
      from (select * from public.eligible_customers order by granted_at desc limit 5000) x), '[]'));
end $$;

-- One ledger row by e-mail: { customer } or { customer: null }.
create or replace function hris.eligible_get(p jsonb) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('customer', (
    select hris.eligible_json(r) from public.eligible_customers r
     where r.email = lower(trim(coalesce(p ->> 'email', '')))));
$$;

-- Step 3 of grantOne(): upsert the ledger row after Shopify (and seeding).
-- p: { email, shopifyCustomerId, firstName, lastName, tags, created, seedStatus,
--      seedFirstPurchaseAt, seedCampaigns, seedError, seedErrorDetail, seedDate,
--      source, metafield }
create or replace function hris.eligible_save(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_email text := lower(trim(coalesce(p ->> 'email', '')));
  v_old public.eligible_customers;
  v_row public.eligible_customers;
  v_now timestamptz := now();
  v_meta jsonb := case when jsonb_typeof(p -> 'metafield') = 'object' then p -> 'metafield' end;
begin
  select * into v_old from public.eligible_customers where email = v_email;
  insert into public.eligible_customers as e (
    email, shopify_customer_id, first_name, last_name, tags, created_in_shopify, seed_status,
    seed_first_purchase_at, seed_campaigns, seed_error, seed_error_detail, seed_date, source,
    granted_by, granted_by_name, granted_at, last_attempt_at, updated_at, metafield_state, verified_at)
  values (
    v_email, p ->> 'shopifyCustomerId', coalesce(p ->> 'firstName', ''), coalesce(p ->> 'lastName', ''),
    coalesce(array(select jsonb_array_elements_text(coalesce(p -> 'tags', '[]'))), '{}'),
    (p ->> 'created')::boolean, coalesce(p ->> 'seedStatus', 'pending'),
    p ->> 'seedFirstPurchaseAt', coalesce(p -> 'seedCampaigns', '[]'), p ->> 'seedError', p ->> 'seedErrorDetail',
    nullif(p ->> 'seedDate', ''), case when p ->> 'source' = 'import' then 'import' else 'manual' end,
    auth.uid(), hris.my_name(), v_now, v_now, v_now, v_meta, case when v_meta is not null then v_now end)
  on conflict (email) do update set
    shopify_customer_id = excluded.shopify_customer_id,
    first_name = excluded.first_name,
    last_name = excluded.last_name,
    tags = excluded.tags,
    -- Once "created here", always so: a retry finds the customer it made.
    created_in_shopify = case when v_old.email is null then excluded.created_in_shopify else e.created_in_shopify end,
    seed_status = excluded.seed_status,
    seed_first_purchase_at = excluded.seed_first_purchase_at,
    seed_campaigns = excluded.seed_campaigns,
    seed_error = excluded.seed_error,
    seed_error_detail = excluded.seed_error_detail,
    seed_date = excluded.seed_date,
    source = coalesce(e.source, excluded.source),
    granted_by = coalesce(e.granted_by, excluded.granted_by),
    granted_by_name = coalesce(e.granted_by_name, excluded.granted_by_name),
    granted_at = coalesce(e.granted_at, excluded.granted_at),
    last_attempt_at = excluded.last_attempt_at,
    updated_at = excluded.updated_at,
    metafield_state = case when v_meta is not null then excluded.metafield_state else e.metafield_state end,
    verified_at = case when v_meta is not null then excluded.verified_at else e.verified_at end
  returning * into v_row;
  return jsonb_build_object('customer', hris.eligible_json(v_row));
exception when others then
  return jsonb_build_object('_status', 500, 'error', 'save_failed', 'detail', sqlerrm);
end $$;

-- recordShopifyFailure(): a ledger row for an e-mail that failed at Shopify.
-- p: { email, firstName, lastName, source, code, detail }
create or replace function hris.eligible_record_failure(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_email text := lower(trim(coalesce(p ->> 'email', '')));
  v_old public.eligible_customers;
  v_now timestamptz := now();
begin
  select * into v_old from public.eligible_customers where email = v_email;
  -- A row that already has a Shopify id is not demoted by a failed retry.
  if v_old.shopify_customer_id is not null then
    return jsonb_build_object('ok', true);
  end if;
  insert into public.eligible_customers as e (
    email, first_name, last_name, seed_status, seed_error, seed_error_detail, source,
    granted_by, granted_by_name, granted_at, last_attempt_at, updated_at)
  values (
    v_email, coalesce(p ->> 'firstName', ''), coalesce(p ->> 'lastName', ''), 'failed', p ->> 'code', p ->> 'detail',
    case when p ->> 'source' = 'import' then 'import' else 'manual' end,
    auth.uid(), hris.my_name(), v_now, v_now, v_now)
  on conflict (email) do update set
    first_name = excluded.first_name,
    last_name = excluded.last_name,
    seed_status = 'failed',
    seed_error = excluded.seed_error,
    seed_error_detail = excluded.seed_error_detail,
    source = coalesce(e.source, excluded.source),
    granted_by = coalesce(e.granted_by, excluded.granted_by),
    granted_by_name = coalesce(e.granted_by_name, excluded.granted_by_name),
    granted_at = coalesce(e.granted_at, excluded.granted_at),
    last_attempt_at = excluded.last_attempt_at,
    updated_at = excluded.updated_at;
  return jsonb_build_object('ok', true);
exception when others then
  -- As in Next.js: the failure record is best effort.
  return jsonb_build_object('ok', false);
end $$;

-- verifyOne(): store what the metafield read returned. p: { email, metafield }
create or replace function hris.eligible_set_verified(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare v_row public.eligible_customers;
begin
  update public.eligible_customers
     set metafield_state = p -> 'metafield', verified_at = now(), updated_at = now()
   where email = lower(trim(coalesce(p ->> 'email', '')))
  returning * into v_row;
  if v_row.email is null then
    return jsonb_build_object('_status', 500, 'error', 'save_failed');
  end if;
  return jsonb_build_object('customer', hris.eligible_json(v_row));
exception when others then
  return jsonb_build_object('_status', 500, 'error', 'save_failed', 'detail', sqlerrm);
end $$;

-- ---- Review marketplace ---------------------------------------------------

-- pullGate() of src/lib/tokopedia/schedule.ts, over the latest run (of one source, or all).
create or replace function hris.reviews_gate(p_source text, p_min_hours numeric) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_status text;
  v_started timestamptz;
  v_at timestamptz;
  v_open constant jsonb := jsonb_build_object('allowed', true, 'nextPullAt', null, 'reason', null, 'overridable', false);
begin
  select r.status::text, r.started_at into v_status, v_started
    from public.marketplace_review_runs r
   where p_source is null or r.source::text = p_source
   order by r.started_at desc limit 1;
  if v_status is null then return v_open; end if;
  if v_status = 'running' then
    v_at := v_started + interval '10 minutes';
    if v_at > now() then
      return jsonb_build_object('allowed', false, 'nextPullAt', hris.sales_iso(v_at), 'reason', 'already_running', 'overridable', false);
    end if;
    return v_open;
  end if;
  if v_status = 'unreachable' then return v_open; end if;
  v_at := v_started + make_interval(secs => 3600 * case v_status
            when 'rejected' then 24 when 'partial' then 6 when 'failed' then 1
            else coalesce(nullif(p_min_hours, 0), 168) end);
  if v_at <= now() then return v_open; end if;
  return jsonb_build_object(
    'allowed', false, 'nextPullAt', hris.sales_iso(v_at),
    'reason', case when v_status = 'rejected' then 'cooldown_rejected' else 'cooldown' end,
    'overridable', v_status <> 'rejected');
end $$;

-- mapRun()
create or replace function hris.reviews_run_json(r public.marketplace_review_runs) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'source', coalesce(r.source::text, 'tokopedia'), 'id', r.id::text,
    'startedAt', coalesce(hris.sales_iso(r.started_at), '1970-01-01T00:00:00.000Z'),
    'finishedAt', hris.sales_iso(r.finished_at),
    'status', coalesce(r.status::text, 'running'),
    'requests', coalesce(r.requests, 0), 'reviewsSeen', coalesce(r.reviews_seen, 0),
    'reviewsNew', coalesce(r.reviews_new, 0), 'withBody', coalesce(r.with_body, 0), 'noBody', coalesce(r.no_body, 0),
    'error', nullif(r.error, ''), 'startedByName', nullif(r.started_by_name, ''));
$$;

-- readState() of /api/tokopedia-reviews. p: { minIntervalHours }
create or replace function hris.reviews_state(p jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_hours numeric := coalesce(nullif((p ->> 'minIntervalHours')::numeric, 0), 168);
  v_products jsonb;
  v_reviews jsonb;
begin
  if not hris.sales_can('reviews.view') then
    return jsonb_build_object('_status', 403, 'error', 'forbidden');
  end if;
  with rv as (
    select * from public.marketplace_reviews order by review_at desc limit 5000
  ), pr as (
    select * from public.marketplace_products order by sort_order
  )
  select
    (select coalesce(jsonb_agg(jsonb_build_object(
        'source', coalesce(x.source::text, 'tokopedia'), 'productId', x.product_id, 'shopifyHandle', coalesce(x.shopify_handle, ''),
        'name', coalesce(x.name, ''), 'active', x.active is distinct from false, 'sortOrder', coalesce(x.sort_order, 0),
        'reviewCount', (select count(*) from rv where rv.product_id = x.product_id)) order by x.sort_order), '[]') from pr x),
    (select coalesce(jsonb_agg(jsonb_build_object(
        'source', coalesce(r.source::text, 'tokopedia'), 'feedbackId', r.feedback_id, 'productId', r.product_id,
        'shopifyHandle', coalesce(r.shopify_handle, ''),
        'productName', coalesce((select x.name from pr x where x.product_id = r.product_id order by x.sort_order desc limit 1), ''),
        'rating', coalesce(r.rating, 0), 'body', coalesce(r.body, ''),
        'reviewAt', coalesce(hris.sales_iso(r.review_at), '1970-01-01T00:00:00.000Z'),
        'reviewerName', coalesce(r.reviewer_name, ''), 'isAnonymous', r.is_anonymous is true,
        'variantName', nullif(r.variant_name, ''), 'reply', nullif(r.reply, ''),
        'pictureUrls', to_jsonb(coalesce(r.picture_urls, '{}')),
        'picturesExpireAt', hris.sales_iso(r.pictures_expire_at),
        'firstSeenAt', coalesce(hris.sales_iso(r.first_seen_at), '1970-01-01T00:00:00.000Z'),
        'exportedAt', hris.sales_iso(r.exported_at)) order by r.review_at desc), '[]') from rv r)
  into v_products, v_reviews;

  return jsonb_build_object(
    'products', v_products,
    'runs', coalesce((select jsonb_agg(hris.reviews_run_json(r) order by r.started_at desc)
                        from (select * from public.marketplace_review_runs order by started_at desc limit 20) r), '[]'),
    'reviews', v_reviews,
    'nextPullAt', hris.reviews_gate(null, v_hours) -> 'nextPullAt',
    'minIntervalHours', v_hours,
    'ready', exists (select 1 from public.marketplace_products where active));
end $$;

-- validProductId() of src/lib/marketplace/sources.ts
create or replace function hris.reviews_valid_product(p_source text, p_id text) returns boolean
language sql immutable set search_path = '' as $$
  select case when p_source = 'shopee' then coalesce(trim(p_id), '') ~ '^\d{3,}_\d{3,}$'
              else coalesce(trim(p_id), '') ~ '^\d{6,}$' end;
$$;

-- POST /api/tokopedia-reviews/products. p: { source, productId, shopifyHandle, name }
create or replace function hris.reviews_product_save(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_source text := case when p ->> 'source' in ('tokopedia', 'shopee') then p ->> 'source' else 'tokopedia' end;
  v_id text := trim(coalesce(p ->> 'productId', ''));
  v_handle text := lower(trim(coalesce(p ->> 'shopifyHandle', '')));
  v_name text := trim(coalesce(p ->> 'name', ''));
begin
  if not hris.sales_can('reviews.manage') then return jsonb_build_object('_status', 403, 'error', 'forbidden'); end if;
  if not hris.reviews_valid_product(v_source, v_id) then return jsonb_build_object('_status', 400, 'error', 'invalid_product_id'); end if;
  if v_handle !~ '^[a-z0-9][a-z0-9-]{1,120}$' then return jsonb_build_object('_status', 400, 'error', 'invalid_handle'); end if;
  if v_name = '' then return jsonb_build_object('_status', 400, 'error', 'name_required'); end if;
  insert into public.marketplace_products (source, product_id, shopify_handle, name, active)
  values (v_source::public.marketplace_source_t, v_id, v_handle, v_name, true)
  on conflict (source, product_id) do update
    set shopify_handle = excluded.shopify_handle, name = excluded.name, active = true;
  return jsonb_build_object('ok', true);
exception when others then
  return jsonb_build_object('_status', 500, 'error', 'save_failed');
end $$;

-- PATCH /api/tokopedia-reviews/products. p: { source, productId, shopifyHandle?, name?, active? }
create or replace function hris.reviews_product_patch(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_source text := case when p ->> 'source' in ('tokopedia', 'shopee') then p ->> 'source' else 'tokopedia' end;
  v_id text := trim(coalesce(p ->> 'productId', ''));
  v_handle text;
  v_name text;
  v_active boolean;
begin
  if not hris.sales_can('reviews.manage') then return jsonb_build_object('_status', 403, 'error', 'forbidden'); end if;
  if not hris.reviews_valid_product(v_source, v_id) then return jsonb_build_object('_status', 400, 'error', 'invalid_product_id'); end if;
  if jsonb_typeof(p -> 'shopifyHandle') = 'string' then
    v_handle := lower(trim(p ->> 'shopifyHandle'));
    if v_handle !~ '^[a-z0-9][a-z0-9-]{1,120}$' then return jsonb_build_object('_status', 400, 'error', 'invalid_handle'); end if;
  end if;
  if jsonb_typeof(p -> 'name') = 'string' then
    v_name := trim(p ->> 'name');
    if v_name = '' then return jsonb_build_object('_status', 400, 'error', 'name_required'); end if;
  end if;
  if jsonb_typeof(p -> 'active') = 'boolean' then v_active := (p ->> 'active')::boolean; end if;
  if v_handle is null and v_name is null and v_active is null then
    return jsonb_build_object('_status', 400, 'error', 'nothing_to_update');
  end if;
  update public.marketplace_products
     set shopify_handle = coalesce(v_handle, shopify_handle), name = coalesce(v_name, name), active = coalesce(v_active, active)
   where source::text = v_source and product_id = v_id;
  return jsonb_build_object('ok', true);
exception when others then
  return jsonb_build_object('_status', 500, 'error', 'save_failed');
end $$;

-- DELETE /api/tokopedia-reviews/products?source&productId — refused while reviews exist.
create or replace function hris.reviews_product_remove(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_source text := case when p ->> 'source' in ('tokopedia', 'shopee') then p ->> 'source' else 'tokopedia' end;
  v_id text := trim(coalesce(p ->> 'productId', ''));
  v_count bigint;
begin
  if not hris.sales_can('reviews.manage') then return jsonb_build_object('_status', 403, 'error', 'forbidden'); end if;
  if not hris.reviews_valid_product(v_source, v_id) then return jsonb_build_object('_status', 400, 'error', 'invalid_product_id'); end if;
  begin
    select count(*) into v_count from public.marketplace_reviews where source::text = v_source and product_id = v_id;
  exception when others then
    return jsonb_build_object('_status', 500, 'error', 'query_failed');
  end;
  if v_count > 0 then return jsonb_build_object('_status', 409, 'error', 'has_reviews'); end if;
  delete from public.marketplace_products where source::text = v_source and product_id = v_id;
  return jsonb_build_object('ok', true);
exception when others then
  return jsonb_build_object('_status', 500, 'error', 'remove_failed');
end $$;

-- POST /api/tokopedia-reviews/export: mark reviews exported (first time only). p: { feedbackIds }
create or replace function hris.reviews_export_mark(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_ids text[] := array(select x from jsonb_array_elements_text(
                    case when jsonb_typeof(p -> 'feedbackIds') = 'array' then p -> 'feedbackIds' else '[]' end) x where x <> '');
  v_n int;
begin
  if not hris.sales_can('reviews.view') then return jsonb_build_object('_status', 403, 'error', 'forbidden'); end if;
  if cardinality(v_ids) = 0 then return jsonb_build_object('_status', 400, 'error', 'invalid_input'); end if;
  update public.marketplace_reviews set exported_at = now() where feedback_id = any(v_ids) and exported_at is null;
  get diagnostics v_n = row_count;
  return jsonb_build_object('marked', v_n);
exception when others then
  return jsonb_build_object('_status', 500, 'error', 'save_failed');
end $$;

-- DELETE /api/tokopedia-reviews/export: undo the marks. p: { feedbackIds }
create or replace function hris.reviews_export_unmark(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_ids text[] := array(select x from jsonb_array_elements_text(
                    case when jsonb_typeof(p -> 'feedbackIds') = 'array' then p -> 'feedbackIds' else '[]' end) x where x <> '');
begin
  if not hris.sales_can('reviews.view') then return jsonb_build_object('_status', 403, 'error', 'forbidden'); end if;
  if cardinality(v_ids) = 0 then return jsonb_build_object('_status', 400, 'error', 'invalid_input'); end if;
  update public.marketplace_reviews set exported_at = null where feedback_id = any(v_ids);
  return jsonb_build_object('ok', true);
exception when others then
  return jsonb_build_object('_status', 500, 'error', 'save_failed');
end $$;

-- ---- Review runs: shared implementation (no grants; called by the wrappers) ----

-- Open a run: gate, targets, ledger ids. Used by the pull button and by ingest "start".
create or replace function hris.reviews_run_start_impl(
  p_source text, p_by_source boolean, p_force boolean, p_min_hours numeric, p_by uuid, p_by_name text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_gate jsonb := hris.reviews_gate(case when p_by_source then p_source end, p_min_hours);
  v_products jsonb;
  v_run uuid;
begin
  if not (v_gate ->> 'allowed')::boolean and not (p_force and (v_gate ->> 'overridable')::boolean) then
    return jsonb_build_object('_status', 429, 'error', coalesce(v_gate ->> 'reason', 'cooldown'),
                              'nextPullAt', v_gate -> 'nextPullAt', 'overridable', v_gate -> 'overridable');
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('productId', product_id, 'shopifyHandle', shopify_handle, 'name', name)
                            order by sort_order), '[]')
    into v_products
    from public.marketplace_products
   where active and (not p_by_source or source::text = p_source);
  if jsonb_array_length(v_products) = 0 then
    return jsonb_build_object('_status', 400, 'error', 'no_products');
  end if;
  insert into public.marketplace_review_runs (status, source, started_by, started_by_name)
  values ('running', p_source::public.marketplace_source_t, p_by, p_by_name)
  returning id into v_run;
  return jsonb_build_object(
    'runId', v_run::text, 'products', v_products,
    'seen', coalesce((select jsonb_agg(feedback_id) from public.marketplace_reviews where source::text = p_source), '[]'));
exception when others then
  return jsonb_build_object('_status', 500, 'error', 'run_start_failed');
end $$;

-- storeReviews(): rows are normalised, deduplicated and rating-checked by the API
-- (toRow shape). New ones are inserted with the run; known ones refresh their
-- photo links when they bring some. Returns which were new.
create or replace function hris.reviews_store_impl(p_source text, p_run uuid, p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_new text[];
begin
  select coalesce(array_agg(r ->> 'feedback_id'), '{}') into v_new
    from jsonb_array_elements(p_rows) r
   where not exists (select 1 from public.marketplace_reviews m
                      where m.source::text = p_source and m.feedback_id = r ->> 'feedback_id');

  insert into public.marketplace_reviews as m (
    source, feedback_id, product_id, shopify_handle, rating, body, review_at, reviewer_name, is_anonymous,
    variant_name, reply, picture_urls, pictures_expire_at, first_run_id)
  select p_source::public.marketplace_source_t, r ->> 'feedback_id', r ->> 'product_id', r ->> 'shopify_handle',
         (r ->> 'rating')::smallint, coalesce(r ->> 'body', ''), (r ->> 'review_at')::timestamptz,
         coalesce(r ->> 'reviewer_name', ''), coalesce((r ->> 'is_anonymous')::boolean, false),
         r ->> 'variant_name', r ->> 'reply',
         coalesce(array(select jsonb_array_elements_text(coalesce(r -> 'picture_urls', '[]'))), '{}'),
         (r ->> 'pictures_expire_at')::timestamptz,
         case when (r ->> 'feedback_id') = any(v_new) then p_run end
    from jsonb_array_elements(p_rows) r
   where (r ->> 'feedback_id') = any(v_new)
      or jsonb_array_length(coalesce(r -> 'picture_urls', '[]')) > 0
  on conflict (source, feedback_id) do update set
    product_id = excluded.product_id, shopify_handle = excluded.shopify_handle, rating = excluded.rating,
    body = excluded.body, review_at = excluded.review_at, reviewer_name = excluded.reviewer_name,
    is_anonymous = excluded.is_anonymous, variant_name = excluded.variant_name, reply = excluded.reply,
    picture_urls = excluded.picture_urls, pictures_expire_at = excluded.pictures_expire_at,
    first_run_id = coalesce(excluded.first_run_id, m.first_run_id);

  return jsonb_build_object('newIds', to_jsonb(v_new));
exception when others then
  return jsonb_build_object('_status', 500, 'error', 'save_failed', 'detail', sqlerrm);
end $$;

-- Photos copied to our own bucket: new links per review. items: [{ feedbackId, urls, allCopied }]
create or replace function hris.reviews_photos_impl(p_source text, p_items jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  update public.marketplace_reviews m
     set picture_urls = array(select jsonb_array_elements_text(i -> 'urls')),
         pictures_expire_at = case when (i ->> 'allCopied')::boolean then null else m.pictures_expire_at end
    from jsonb_array_elements(coalesce(p_items, '[]')) i
   where m.source::text = p_source and m.feedback_id = i ->> 'feedbackId';
  return jsonb_build_object('ok', true);
end $$;

-- Close a run. p: { status, requests?, reviewsSeen?, reviewsNew?, withBody?, noBody?, error? }
create or replace function hris.reviews_close_impl(p_run uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  update public.marketplace_review_runs
     set finished_at = now(),
         status = (p ->> 'status')::public.marketplace_run_status_t,
         requests = coalesce((p ->> 'requests')::int, requests),
         reviews_seen = coalesce((p ->> 'reviewsSeen')::int, reviews_seen),
         reviews_new = coalesce((p ->> 'reviewsNew')::int, reviews_new),
         with_body = coalesce((p ->> 'withBody')::int, with_body),
         no_body = coalesce((p ->> 'noBody')::int, no_body),
         error = left(nullif(p ->> 'error', ''), 300)
   where id = p_run;
  return jsonb_build_object('ok', true);
end $$;

-- ---- Review runs: the pull button (caller with reviews.pull) ----

-- p: { force, minIntervalHours }
create or replace function hris.reviews_pull_start(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not hris.sales_can('reviews.pull') then return jsonb_build_object('_status', 403, 'error', 'forbidden'); end if;
  -- The button pulls Tokopedia; Next.js read the gate and the targets over all sources.
  return hris.reviews_run_start_impl(
    'tokopedia', false,
    coalesce((p ->> 'force')::boolean, false) and hris.sales_can('reviews.manage'),
    coalesce(nullif((p ->> 'minIntervalHours')::numeric, 0), 168), auth.uid(), hris.my_name());
end $$;

-- p: { runId, rows }
create or replace function hris.reviews_pull_store(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not hris.sales_can('reviews.pull') then return jsonb_build_object('_status', 403, 'error', 'forbidden'); end if;
  return hris.reviews_store_impl('tokopedia', (p ->> 'runId')::uuid, coalesce(p -> 'rows', '[]'));
end $$;

-- p: { items }
create or replace function hris.reviews_pull_photos(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not hris.sales_can('reviews.pull') then return jsonb_build_object('_status', 403, 'error', 'forbidden'); end if;
  return hris.reviews_photos_impl('tokopedia', p -> 'items');
end $$;

-- p: { runId, status, … }
create or replace function hris.reviews_pull_close(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not hris.sales_can('reviews.pull') then return jsonb_build_object('_status', 403, 'error', 'forbidden'); end if;
  return hris.reviews_close_impl((p ->> 'runId')::uuid, p);
end $$;

-- ---- Review runs: machine paths (hris_app only; the API checked the Bearer secret) ----
--
-- p.action:
--   start     { source, force, minIntervalHours }  → { runId, products, seen } | 429/400/500
--   store     { source, runId, rows }               → { newIds } | 500
--   photos    { source, items }                      → { ok }
--   close     { runId, status, … }                   → { ok }
--   products  { source }                             → { ids }  (already mapped, for discover)
--   discover  { rows: [{ source, product_id, name, shopify_handle, active }] } → { ok } | 500
create or replace function hris.reviews_job(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_source text := case when p ->> 'source' in ('tokopedia', 'shopee') then p ->> 'source' else 'tokopedia' end;
begin
  case p ->> 'action'
    when 'start' then
      return hris.reviews_run_start_impl(v_source, true, coalesce((p ->> 'force')::boolean, false),
                                         coalesce(nullif((p ->> 'minIntervalHours')::numeric, 0), 168), null, 'penarik lokal');
    when 'store' then
      return hris.reviews_store_impl(v_source, (p ->> 'runId')::uuid, coalesce(p -> 'rows', '[]'));
    when 'photos' then
      return hris.reviews_photos_impl(v_source, p -> 'items');
    when 'close' then
      return hris.reviews_close_impl((p ->> 'runId')::uuid, p);
    when 'products' then
      return jsonb_build_object('ids', coalesce((select jsonb_agg(product_id) from public.marketplace_products
                                                   where source::text = v_source), '[]'));
    when 'discover' then
      begin
        insert into public.marketplace_products (source, product_id, name, shopify_handle, active)
        select (r ->> 'source')::public.marketplace_source_t, r ->> 'product_id', r ->> 'name',
               coalesce(r ->> 'shopify_handle', ''), coalesce((r ->> 'active')::boolean, false)
          from jsonb_array_elements(coalesce(p -> 'rows', '[]')) r
        on conflict (source, product_id) do update
          set name = excluded.name, shopify_handle = excluded.shopify_handle, active = excluded.active;
        return jsonb_build_object('ok', true);
      exception when others then
        return jsonb_build_object('_status', 500, 'error', 'save_failed', 'detail', sqlerrm);
      end;
    else
      return jsonb_build_object('_status', 400, 'error', 'invalid_input');
  end case;
end $$;

-- ---- Blast WhatsApp ---------------------------------------------------------

-- deliveryState() of src/lib/qontak/delivery.ts.
create or replace function hris.wa_delivery_state(p_status text, p_delivery text, p_sent timestamptz) returns text
language sql stable set search_path = '' as $$
  select case
    when p_status is distinct from 'sent' then
      case when p_status in ('queued', 'sending', 'skipped', 'failed', 'unknown') then p_status else 'unknown' end
    when p_delivery = 'read' then 'read'
    when p_delivery = 'delivered' then 'delivered'
    when p_delivery = 'failed' then 'undelivered'
    when p_sent is null or now() - p_sent > interval '48 hours' then 'unconfirmed'
    when p_delivery = 'sent' then 'sent_wa'
    else 'accepted' end;
$$;

-- countsFor(): per campaign, as an object keyed by campaign id.
create or replace function hris.wa_counts(p_ids uuid[]) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_object_agg(campaign_id::text, jsonb_build_object(
      'total', total, 'queued', queued, 'sending', sending, 'sent', sent, 'failed', failed, 'skipped', skipped,
      'unknown', unknown, 'delivered', delivered, 'read', read, 'undelivered', undelivered,
      'awaiting', awaiting, 'unconfirmed', unconfirmed)), '{}')
    from (
      select campaign_id,
             count(*) as total,
             count(*) filter (where status = 'queued') as queued,
             count(*) filter (where status = 'sending') as sending,
             count(*) filter (where status = 'sent') as sent,
             count(*) filter (where status = 'failed') as failed,
             count(*) filter (where status = 'skipped') as skipped,
             count(*) filter (where status = 'unknown') as unknown,
             count(*) filter (where st in ('read', 'delivered')) as delivered,
             count(*) filter (where st = 'read') as read,
             count(*) filter (where st = 'undelivered') as undelivered,
             count(*) filter (where st in ('accepted', 'sent_wa')) as awaiting,
             count(*) filter (where st = 'unconfirmed') as unconfirmed
        from (select campaign_id, status, hris.wa_delivery_state(status, delivery_status, sent_at) as st
                from public.wa_campaign_recipients where campaign_id = any(p_ids)) x
       group by campaign_id) c;
$$;

-- emptyCounts()
create or replace function hris.wa_empty_counts() returns jsonb
language sql immutable set search_path = '' as $$
  select '{"total":0,"queued":0,"sending":0,"sent":0,"failed":0,"skipped":0,"unknown":0,"delivered":0,"read":0,"undelivered":0,"awaiting":0,"unconfirmed":0}'::jsonb;
$$;

-- GET /api/wa-blast/campaigns: the last 30 non-draft campaigns with their counts (RLS: receipt.view).
create or replace function hris.wa_campaigns() returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_ids uuid[];
  v_counts jsonb;
begin
  select coalesce(array_agg(id), '{}') into v_ids
    from (select id from public.wa_campaigns where status <> 'draft' order by created_at desc limit 30) x;
  v_counts := hris.wa_counts(v_ids);
  return jsonb_build_object('campaigns', coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', c.id, 'name', c.name, 'source', c.source, 'template_name', c.template_name, 'status', c.status,
             'stop_reason', c.stop_reason, 'created_by_name', c.created_by_name, 'created_at', c.created_at,
             'started_at', c.started_at, 'finished_at', c.finished_at,
             'counts', coalesce(v_counts -> c.id::text, hris.wa_empty_counts()))
           order by c.created_at desc)
      from public.wa_campaigns c where c.id = any(v_ids)), '[]'));
end $$;

-- The recipient columns the screens read (COLS of the Next.js route).
create or replace function hris.wa_recipient_json(r public.wa_campaign_recipients) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', r.id, 'seq', r.seq, 'phone', r.phone, 'name', r.name, 'awb', r.awb, 'vals', r.vals, 'status', r.status,
    'last_error', r.last_error, 'attempts', r.attempts, 'sent_at', r.sent_at,
    'delivery_status', r.delivery_status, 'delivery_error', r.delivery_error);
$$;

-- GET /api/wa-blast/campaigns/{id}[?full=1]. p: { id, full }
create or replace function hris.wa_campaign(p jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_id uuid;
  v_camp public.wa_campaigns;
  v_counts jsonb;
  v_window constant timestamptz := now() - interval '48 hours';
  v_until timestamptz;
  v_from timestamptz;
  v_wait jsonb;
begin
  if coalesce(p ->> 'id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return jsonb_build_object('_status', 404, 'error', 'not_found');
  end if;
  v_id := (p ->> 'id')::uuid;
  select * into v_camp from public.wa_campaigns where id = v_id;
  if v_camp.id is null then return jsonb_build_object('_status', 404, 'error', 'not_found'); end if;
  v_counts := coalesce(hris.wa_counts(array[v_id]) -> v_id::text, hris.wa_empty_counts());

  if coalesce(p ->> 'full', '') in ('1', 'true') then
    return jsonb_build_object('campaign', to_jsonb(v_camp), 'counts', v_counts, 'recipients', coalesce((
      select jsonb_agg(hris.wa_recipient_json(r) order by r.seq) from public.wa_campaign_recipients r
       where r.campaign_id = v_id), '[]'));
  end if;

  select r.next_attempt_at into v_until from public.wa_campaign_recipients r
   where r.campaign_id = v_id and r.status = 'queued' and r.last_error like 'rate_wait%'
     and r.next_attempt_at > now() - interval '90 seconds'
   order by r.next_attempt_at desc limit 1;
  if v_until is not null then
    select r.sent_at into v_from from public.wa_campaign_recipients r
     where r.status = 'sent' and r.sent_at <= v_until and r.sent_at > v_until - interval '10 minutes'
     order by r.sent_at desc limit 1;
    v_wait := jsonb_build_object('until', v_until, 'from', v_from);
  end if;

  return jsonb_build_object(
    'campaign', to_jsonb(v_camp),
    'counts', v_counts,
    'recent', coalesce((select jsonb_agg(hris.wa_recipient_json(r) order by r.last_attempt_at desc)
                          from (select * from public.wa_campaign_recipients
                                 where campaign_id = v_id and last_attempt_at is not null
                                 order by last_attempt_at desc limit 12) r), '[]'),
    'problems', coalesce((select jsonb_agg(hris.wa_recipient_json(r) order by r.seq) from (
        (select * from public.wa_campaign_recipients
          where campaign_id = v_id and (status in ('failed', 'unknown') or delivery_status = 'failed')
          order by seq limit 300)
        union all
        (select * from public.wa_campaign_recipients
          where campaign_id = v_id and status = 'sent' and sent_at < v_window
            and (delivery_status is null or delivery_status not in ('delivered', 'read', 'failed'))
          order by seq limit 300)) r
       where hris.wa_delivery_state(r.status, r.delivery_status, r.sent_at) in ('failed', 'unknown', 'undelivered', 'unconfirmed')), '[]'),
    'bulkWait', v_wait,
    'pending', coalesce((select jsonb_agg(hris.wa_recipient_json(r) order by r.seq)
                           from (select * from public.wa_campaign_recipients
                                  where campaign_id = v_id and status = 'sent' and sent_at >= v_window
                                    and (delivery_status is null or delivery_status not in ('delivered', 'read', 'failed'))
                                  order by seq limit 100) r), '[]'));
end $$;

-- createCampaign() after the API has checked the template, the channel and each
-- recipient (phone, slots, duplicates) and built the Qontak parameters.
-- p: { name, source, templateId, templateName, language, channelId, channelPhone, templateBody, engine,
--      rows: [{ phone, name, awb, vals, params }] }   →  { id, queued, skipped }
create or replace function hris.wa_create(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_rows jsonb := coalesce(p -> 'rows', '[]');
  v_skipped int;
  v_total int := jsonb_array_length(coalesce(p -> 'rows', '[]'));
begin
  if not hris.sales_can('receipt.view') then return jsonb_build_object('_status', 403, 'error', 'forbidden'); end if;
  insert into public.wa_campaigns (name, source, template_id, template_name, language, channel_integration_id,
                                   channel_phone, template_body, engine, status, created_by, created_by_name)
  values (p ->> 'name', p ->> 'source', p ->> 'templateId', p ->> 'templateName', coalesce(p ->> 'language', 'id'),
          p ->> 'channelId', p ->> 'channelPhone', coalesce(p ->> 'templateBody', ''),
          case when p ->> 'engine' = 'bulk' then 'bulk' else 'direct' end, 'draft', auth.uid(), hris.my_name())
  returning id into v_id;

  -- Anti double blast: a tracking number already sent in the last 14 days (and
  -- not refused by WhatsApp) is skipped.
  with sent_before as (
    select distinct on (awb) awb, sent_at
      from public.wa_campaign_recipients
     where status = 'sent' and sent_at >= now() - interval '14 days' and awb <> ''
       and delivery_status is distinct from 'failed'
       and awb in (select r ->> 'awb' from jsonb_array_elements(v_rows) r)
     order by awb, sent_at desc
  )
  insert into public.wa_campaign_recipients (campaign_id, seq, phone, name, awb, vals, params, status, last_error)
  select v_id, (o - 1)::int, r ->> 'phone', coalesce(r ->> 'name', ''), coalesce(r ->> 'awb', ''),
         coalesce(r -> 'vals', '{}'), coalesce(r -> 'params', '{}'),
         case when s.sent_at is not null then 'skipped' else 'queued' end,
         case when s.sent_at is not null then 'already_sent:' || (to_jsonb(s.sent_at) #>> '{}') end
    from jsonb_array_elements(v_rows) with ordinality as t(r, o)
    left join sent_before s on s.awb = nullif(r ->> 'awb', '');

  select count(*) into v_skipped from public.wa_campaign_recipients where campaign_id = v_id and status = 'skipped';

  -- Drafts never sent are cleared after a day.
  delete from public.wa_campaigns where status = 'draft' and created_at < now() - interval '1 day';

  return jsonb_build_object('id', v_id, 'queued', v_total - v_skipped, 'skipped', v_skipped);
exception when others then
  return jsonb_build_object('_status', 502, 'error', 'qontak_failed', 'detail', sqlerrm);
end $$;

-- DELETE /api/wa-blast/campaigns/{id}: a draft is deleted; a running campaign skips its queue.
create or replace function hris.wa_cancel(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_status text;
begin
  if not hris.sales_can('receipt.view') then return jsonb_build_object('_status', 403, 'error', 'forbidden'); end if;
  if coalesce(p ->> 'id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return jsonb_build_object('_status', 404, 'error', 'not_found');
  end if;
  v_id := (p ->> 'id')::uuid;
  select status into v_status from public.wa_campaigns where id = v_id;
  if v_status is null then return jsonb_build_object('_status', 404, 'error', 'not_found'); end if;
  if v_status = 'draft' then
    delete from public.wa_campaigns where id = v_id;
    return jsonb_build_object('ok', true, 'deleted', true);
  end if;
  if v_status <> 'sending' then return jsonb_build_object('_status', 409, 'error', 'not_running'); end if;
  update public.wa_campaign_recipients set status = 'skipped', last_error = 'cancelled'
   where campaign_id = v_id and status = 'queued';
  update public.wa_campaigns set status = 'cancelled', finished_at = now() where id = v_id;
  return jsonb_build_object('ok', true);
end $$;

-- POST /api/wa-blast/campaigns/{id}/send: draft → sending (idempotent).
-- → { ok, queued, started: true } | { ok, already: <status> } | 404
create or replace function hris.wa_start(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_count int;
  v_status text;
begin
  if not hris.sales_can('receipt.view') then return jsonb_build_object('_status', 403, 'error', 'forbidden'); end if;
  if coalesce(p ->> 'id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return jsonb_build_object('_status', 404, 'error', 'not_found');
  end if;
  v_id := (p ->> 'id')::uuid;
  select count(*) into v_count from public.wa_campaign_recipients where campaign_id = v_id and status = 'queued';
  update public.wa_campaigns set status = 'sending', started_at = now() where id = v_id and status = 'draft';
  if not found then
    select status into v_status from public.wa_campaigns where id = v_id;
    if v_status is null then return jsonb_build_object('_status', 404, 'error', 'not_found'); end if;
    return jsonb_build_object('ok', true, 'already', v_status);
  end if;
  if v_count = 0 then
    -- Every recipient was skipped (already sent): close at once.
    update public.wa_campaigns set status = 'done', finished_at = now() where id = v_id;
  end if;
  return jsonb_build_object('ok', true, 'queued', v_count, 'started', true);
end $$;

-- POST /api/wa-blast/campaigns/{id}/retry: a person re-queues what may be sent again.
-- p: { id, ids? }
create or replace function hris.wa_retry(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_status text;
  v_only uuid[];
  v_pick uuid[];
  v_dupes uuid[];
  v_n int;
  v_open int;
begin
  if not hris.sales_can('receipt.view') then return jsonb_build_object('_status', 403, 'error', 'forbidden'); end if;
  if jsonb_typeof(p -> 'ids') = 'array' then
    select coalesce(array_agg(x::uuid), '{}') into v_only
      from (select x from jsonb_array_elements_text(p -> 'ids') with ordinality t(x, o) order by o limit 200) s
     where x ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
    if jsonb_array_length(p -> 'ids') = 0 then return jsonb_build_object('ok', true, 'requeued', 0); end if;
  end if;
  if coalesce(p ->> 'id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return jsonb_build_object('_status', 404, 'error', 'not_found');
  end if;
  v_id := (p ->> 'id')::uuid;
  select status into v_status from public.wa_campaigns where id = v_id;
  if v_status is null then return jsonb_build_object('_status', 404, 'error', 'not_found'); end if;
  if v_status = 'draft' then return jsonb_build_object('_status', 409, 'error', 'not_running'); end if;

  -- Judged again here with the screen's rules: what arrived is never re-sent.
  select coalesce(array_agg(id), '{}') into v_pick
    from public.wa_campaign_recipients
   where campaign_id = v_id and status in ('failed', 'unknown', 'sent')
     and (v_only is null or id = any(v_only))
     and hris.wa_delivery_state(status, delivery_status, sent_at) in ('failed', 'unknown', 'undelivered', 'unconfirmed');

  -- Per tracking number: already sent by another campaign in 14 days → skipped.
  with other as (
    select distinct on (awb) awb, sent_at from public.wa_campaign_recipients
     where campaign_id <> v_id and status = 'sent' and sent_at >= now() - interval '14 days' and awb <> ''
       and delivery_status is distinct from 'failed'
     order by awb, sent_at desc
  ), d as (
    update public.wa_campaign_recipients r
       set status = 'skipped', last_error = 'already_sent:' || (to_jsonb(o.sent_at) #>> '{}')
      from other o
     where r.id = any(v_pick) and r.awb <> '' and r.awb = o.awb
    returning r.id
  )
  select coalesce(array_agg(id), '{}') into v_dupes from d;
  v_pick := array(select x from unnest(v_pick) x where not x = any(v_dupes));

  update public.wa_campaign_recipients
     set status = 'queued', attempts = 0, next_attempt_at = null, last_error = null, delivery_status = null,
         delivery_error = null, delivery_checked_at = null, qontak_ref = null, sent_at = null, bulk_list_id = null
   where id = any(v_pick);
  get diagnostics v_n = row_count;

  select count(*) into v_open from public.wa_campaign_recipients where campaign_id = v_id and status = 'queued';
  if v_open = 0 then return jsonb_build_object('ok', true, 'requeued', 0); end if;
  update public.wa_campaigns set status = 'sending', stop_reason = null, finished_at = null, bulk_list_id = null
   where id = v_id;
  return jsonb_build_object('ok', true, 'requeued', case when v_n > 0 then v_n else v_open end);
end $$;

-- campaignOmniItems() input: the receipt campaign's tracking rows (the API picks the courier).
-- → { templateName, rows: [{ phone, name, awb, kind }] }
create or replace function hris.wa_omni_items(p jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare v_camp public.wa_campaigns;
begin
  select * into v_camp from public.wa_campaigns
   where id::text = coalesce(p ->> 'id', '') and source = 'receipt';
  if v_camp.id is null then return jsonb_build_object('templateName', '', 'rows', '[]'::jsonb); end if;
  return jsonb_build_object('templateName', coalesce(v_camp.template_name, ''), 'rows', coalesce((
    select jsonb_agg(jsonb_build_object('phone', r.phone, 'name', coalesce(r.name, ''), 'awb', r.awb,
                                        'kind', r.vals ->> 'meta:order'))
      from public.wa_campaign_recipients r
     where r.campaign_id = v_camp.id and r.awb <> ''), '[]'));
end $$;

-- ---- Blast WhatsApp: queue worker (hris_app only) -------------------------
--
-- Everything src/lib/qontak/{store,engine,bulk}.ts did with the service role,
-- for the scheduled worker (owned by the jobs module):
--   lease_acquire { holder, seconds } → { ok }      lease_release { holder } → { ok }
--   budget { perMinute } → { budget }               claim { limit } → { rows }   (claim_wa_recipients)
--   campaigns { ids } → { campaigns: [{ id, name, template_id, channel_integration_id, language, bulk_list_id, engine }] }
--   bulk_campaigns → { campaigns } (sending, engine bulk, by started_at)
--   queued_rows { campaignId, listId? } → { rows: [{ id, phone, name, params, attempts, next_attempt_at, last_error }] }
--   recipients_patch { ids, patch } → { updated }   (columns: status, attempts, next_attempt_at, last_attempt_at,
--        last_error, qontak_ref, sent_at, bulk_list_id, delivery_status, delivery_error, delivery_checked_at;
--        the value "now" for a time column means now())
--   campaign_patch { id, patch } → { updated }      (status, stop_reason, finished_at, bulk_list_id, engine, qontak_broadcast_id)
--   attempts { id } → { attempts }
--   delivery_due { limit } → { rows: [{ qontak_ref, delivery_checked_at }] }
--   delivery_members { ref } → { rows: [{ id, phone }] }
--   finalize → { ok }                               cron_token → { token }
create or replace function hris.wa_job(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_patch jsonb := coalesce(p -> 'patch', '{}');
  v_ids uuid[];
  v_n int;
begin
  case p ->> 'action'
    when 'lease_acquire' then
      return jsonb_build_object('ok', public.acquire_wa_lease(p ->> 'holder', (p ->> 'seconds')::int));
    when 'lease_release' then
      perform public.release_wa_lease(p ->> 'holder');
      return jsonb_build_object('ok', true);
    when 'budget' then
      return jsonb_build_object('budget', public.wa_rate_budget(coalesce((p ->> 'perMinute')::int, 55)));
    when 'claim' then
      return jsonb_build_object('rows', coalesce((select jsonb_agg(to_jsonb(r))
                                                    from public.claim_wa_recipients(coalesce((p ->> 'limit')::int, 1)) r), '[]'));
    when 'campaigns' then
      return jsonb_build_object('campaigns', coalesce((
        select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'template_id', c.template_id,
                 'channel_integration_id', c.channel_integration_id, 'language', c.language,
                 'bulk_list_id', c.bulk_list_id, 'engine', c.engine))
          from public.wa_campaigns c
         where c.id::text in (select jsonb_array_elements_text(coalesce(p -> 'ids', '[]')))), '[]'));
    when 'bulk_campaigns' then
      return jsonb_build_object('campaigns', coalesce((
        select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'template_id', c.template_id,
                 'channel_integration_id', c.channel_integration_id, 'language', c.language,
                 'bulk_list_id', c.bulk_list_id) order by c.started_at)
          from public.wa_campaigns c where c.status = 'sending' and c.engine = 'bulk'), '[]'));
    when 'queued_rows' then
      return jsonb_build_object('rows', coalesce((
        select jsonb_agg(jsonb_build_object('id', r.id, 'phone', r.phone, 'name', r.name, 'params', r.params,
                 'attempts', r.attempts, 'next_attempt_at', r.next_attempt_at, 'last_error', r.last_error) order by r.seq)
          from public.wa_campaign_recipients r
         where r.campaign_id::text = p ->> 'campaignId' and r.status = 'queued'
           and case when coalesce(p ->> 'listId', '') <> '' then r.bulk_list_id = p ->> 'listId'
                    else r.bulk_list_id is null and (r.next_attempt_at is null or r.next_attempt_at <= now()) end), '[]'));
    when 'recipients_patch' then
      select coalesce(array_agg(x::uuid), '{}') into v_ids from jsonb_array_elements_text(coalesce(p -> 'ids', '[]')) x;
      update public.wa_campaign_recipients r set
        status = case when v_patch ? 'status' then v_patch ->> 'status' else r.status end,
        attempts = case when v_patch ? 'attempts' then (v_patch ->> 'attempts')::int else r.attempts end,
        next_attempt_at = case when v_patch ? 'next_attempt_at' then hris.wa_job_time(v_patch -> 'next_attempt_at') else r.next_attempt_at end,
        last_attempt_at = case when v_patch ? 'last_attempt_at' then hris.wa_job_time(v_patch -> 'last_attempt_at') else r.last_attempt_at end,
        last_error = case when v_patch ? 'last_error' then left(v_patch ->> 'last_error', 500) else r.last_error end,
        qontak_ref = case when v_patch ? 'qontak_ref' then v_patch ->> 'qontak_ref' else r.qontak_ref end,
        sent_at = case when v_patch ? 'sent_at' then hris.wa_job_time(v_patch -> 'sent_at') else r.sent_at end,
        bulk_list_id = case when v_patch ? 'bulk_list_id' then v_patch ->> 'bulk_list_id' else r.bulk_list_id end,
        delivery_status = case when v_patch ? 'delivery_status' then v_patch ->> 'delivery_status' else r.delivery_status end,
        delivery_error = case when v_patch ? 'delivery_error' then v_patch ->> 'delivery_error' else r.delivery_error end,
        delivery_checked_at = case when v_patch ? 'delivery_checked_at' then hris.wa_job_time(v_patch -> 'delivery_checked_at') else r.delivery_checked_at end
       where r.id = any(v_ids);
      get diagnostics v_n = row_count;
      return jsonb_build_object('updated', v_n);
    when 'campaign_patch' then
      update public.wa_campaigns c set
        status = case when v_patch ? 'status' then v_patch ->> 'status' else c.status end,
        stop_reason = case when v_patch ? 'stop_reason' then left(v_patch ->> 'stop_reason', 500) else c.stop_reason end,
        finished_at = case when v_patch ? 'finished_at' then hris.wa_job_time(v_patch -> 'finished_at') else c.finished_at end,
        bulk_list_id = case when v_patch ? 'bulk_list_id' then v_patch ->> 'bulk_list_id' else c.bulk_list_id end,
        engine = case when v_patch ? 'engine' then v_patch ->> 'engine' else c.engine end,
        qontak_broadcast_id = case when v_patch ? 'qontak_broadcast_id' then v_patch ->> 'qontak_broadcast_id' else c.qontak_broadcast_id end
       where c.id::text = p ->> 'id';
      get diagnostics v_n = row_count;
      return jsonb_build_object('updated', v_n);
    when 'attempts' then
      return jsonb_build_object('attempts', (select attempts from public.wa_campaign_recipients where id::text = p ->> 'id'));
    when 'delivery_due' then
      return jsonb_build_object('rows', coalesce((
        select jsonb_agg(jsonb_build_object('qontak_ref', r.qontak_ref, 'delivery_checked_at', r.delivery_checked_at)
                         order by r.delivery_checked_at nulls first)
          from (select qontak_ref, delivery_checked_at from public.wa_campaign_recipients
                 where status = 'sent' and qontak_ref is not null and sent_at >= now() - interval '48 hours'
                   and (delivery_status is null or delivery_status not in ('delivered', 'read', 'failed'))
                 order by delivery_checked_at nulls first
                 limit coalesce((p ->> 'limit')::int, 200)) r), '[]'));
    when 'delivery_members' then
      return jsonb_build_object('rows', coalesce((
        select jsonb_agg(jsonb_build_object('id', r.id, 'phone', r.phone))
          from public.wa_campaign_recipients r
         where r.qontak_ref = p ->> 'ref' and r.status = 'sent'
           and (r.delivery_status is null or r.delivery_status not in ('delivered', 'read', 'failed'))), '[]'));
    when 'finalize' then
      perform public.finalize_wa_campaigns();
      return jsonb_build_object('ok', true);
    when 'cron_token' then
      return jsonb_build_object('token', (select token from public.cron_secrets where name = 'wa-blast-worker'));
    else
      return jsonb_build_object('_status', 400, 'error', 'invalid_input');
  end case;
end $$;

-- A time value of a worker patch: null, "now", or an ISO time.
create or replace function hris.wa_job_time(p jsonb) returns timestamptz
language sql stable set search_path = '' as $$
  select case when p is null or jsonb_typeof(p) = 'null' then null
              when p #>> '{}' = 'now' then now()
              else (p #>> '{}')::timestamptz end;
$$;

-- ---- Grants -------------------------------------------------------------------

revoke all on function
  hris.sales_can(text), hris.sales_guard(jsonb), hris.sales_iso(timestamptz),
  hris.eligible_json(public.eligible_customers), hris.eligible_state(), hris.eligible_get(jsonb),
  hris.eligible_save(jsonb), hris.eligible_record_failure(jsonb), hris.eligible_set_verified(jsonb),
  hris.reviews_gate(text, numeric), hris.reviews_run_json(public.marketplace_review_runs), hris.reviews_state(jsonb),
  hris.reviews_valid_product(text, text), hris.reviews_product_save(jsonb), hris.reviews_product_patch(jsonb),
  hris.reviews_product_remove(jsonb), hris.reviews_export_mark(jsonb), hris.reviews_export_unmark(jsonb),
  hris.reviews_run_start_impl(text, boolean, boolean, numeric, uuid, text), hris.reviews_store_impl(text, uuid, jsonb),
  hris.reviews_photos_impl(text, jsonb), hris.reviews_close_impl(uuid, jsonb),
  hris.reviews_pull_start(jsonb), hris.reviews_pull_store(jsonb), hris.reviews_pull_photos(jsonb),
  hris.reviews_pull_close(jsonb), hris.reviews_job(jsonb),
  hris.wa_delivery_state(text, text, timestamptz), hris.wa_counts(uuid[]), hris.wa_empty_counts(), hris.wa_campaigns(),
  hris.wa_recipient_json(public.wa_campaign_recipients), hris.wa_campaign(jsonb), hris.wa_create(jsonb),
  hris.wa_cancel(jsonb), hris.wa_start(jsonb), hris.wa_retry(jsonb), hris.wa_omni_items(jsonb),
  hris.wa_job(jsonb), hris.wa_job_time(jsonb)
from public, anon;

grant execute on function
  hris.sales_can(text), hris.sales_guard(jsonb), hris.sales_iso(timestamptz),
  hris.eligible_json(public.eligible_customers), hris.eligible_state(), hris.eligible_get(jsonb),
  hris.eligible_save(jsonb), hris.eligible_record_failure(jsonb), hris.eligible_set_verified(jsonb),
  hris.reviews_gate(text, numeric), hris.reviews_run_json(public.marketplace_review_runs), hris.reviews_state(jsonb),
  hris.reviews_valid_product(text, text), hris.reviews_product_save(jsonb), hris.reviews_product_patch(jsonb),
  hris.reviews_product_remove(jsonb), hris.reviews_export_mark(jsonb), hris.reviews_export_unmark(jsonb),
  hris.reviews_pull_start(jsonb), hris.reviews_pull_store(jsonb), hris.reviews_pull_photos(jsonb),
  hris.reviews_pull_close(jsonb),
  hris.wa_delivery_state(text, text, timestamptz), hris.wa_counts(uuid[]), hris.wa_empty_counts(), hris.wa_campaigns(),
  hris.wa_recipient_json(public.wa_campaign_recipients), hris.wa_campaign(jsonb), hris.wa_create(jsonb),
  hris.wa_cancel(jsonb), hris.wa_start(jsonb), hris.wa_retry(jsonb), hris.wa_omni_items(jsonb)
to authenticated;

-- The shared run implementation is reached only through the checked wrappers.
revoke all on function
  hris.reviews_run_start_impl(text, boolean, boolean, numeric, uuid, text), hris.reviews_store_impl(text, uuid, jsonb),
  hris.reviews_photos_impl(text, jsonb), hris.reviews_close_impl(uuid, jsonb)
from authenticated;

-- Machine paths: the API's own role only.
grant usage on schema hris to hris_app;
grant execute on function hris.reviews_job(jsonb), hris.wa_job(jsonb), hris.wa_job_time(jsonb) to hris_app;
