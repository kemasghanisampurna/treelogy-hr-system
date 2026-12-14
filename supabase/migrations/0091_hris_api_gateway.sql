-- =============================================================================
-- 0091 · Gateway for the Rust API (Astro + Rust rewrite)
-- -----------------------------------------------------------------------------
-- The Rust API connects through the Supabase transaction pooler as its own
-- least-privileged role, hris_app, and runs every request as the signed-in user
-- with ONE statement:
--
--   select public.hris__api(claims, sql, args)
--     1. adopt the verified session   request.jwt.claims := p_claims
--     2. drop to the API role         SET LOCAL ROLE authenticated
--     3. run the operation            p_sql, with p_args as its only parameter $1
--
-- Everything after step 2 is subject to exactly the same row level security,
-- has_perm() and is_hr() checks as requests from the Next.js app, so both apps
-- can run against this database side by side.
--
-- Purely additive: no table, policy or function the Next.js app uses changes.
-- The role's password is set separately with a SCRAM verifier
-- (scripts/make-db-credentials.mjs), so no password is ever stored in a migration.
-- =============================================================================

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'hris_app') then
    create role hris_app login noinherit;
  end if;
end;
$$;

grant authenticated to hris_app;

-- A stuck request must not hold a pooled connection or a row lock for long.
alter role hris_app set statement_timeout = '20s';
alter role hris_app set idle_in_transaction_session_timeout = '30s';
alter role hris_app set lock_timeout = '8s';

create or replace function public.hris__api(p_claims jsonb, p_sql text, p_args jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_result jsonb;
begin
  perform set_config('request.jwt.claims', coalesce(p_claims, '{}'::jsonb)::text, true);
  perform set_config('role', 'authenticated', true);
  execute p_sql into v_result using coalesce(p_args, '{}'::jsonb);
  return v_result;
end;
$$;

-- SECURITY INVOKER and executable by hris_app only: it grants nothing the role
-- could not already do, and it is not reachable through the public API.
revoke all on function public.hris__api(jsonb, text, jsonb) from public, anon, authenticated;
grant execute on function public.hris__api(jsonb, text, jsonb) to hris_app;
