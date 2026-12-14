-- /api/cron/* on the Rust API: checks the bearer token pg_cron sends against
-- public.cron_secrets, as the Next.js cron routes did, without the token ever
-- leaving the database. Function only; no schema change.
--
-- p = { name, token } → { ok }

create or replace function hris.job_cron_check(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform hris.job_guard();
  return jsonb_build_object('ok', coalesce(p ->> 'token', '') <> '' and exists (
    select 1 from public.cron_secrets s
     where s.name = p ->> 'name' and s.token is not null and s.token = p ->> 'token'));
end;
$$;

revoke all on function hris.job_cron_check(jsonb) from public, anon, authenticated, service_role;
grant execute on function hris.job_cron_check(jsonb) to hris_app;
