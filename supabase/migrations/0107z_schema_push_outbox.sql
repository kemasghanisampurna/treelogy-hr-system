-- =============================================================================
-- 0107z · Push outbox: bell notifications reach the phone (NOT APPLIED YET)
-- -----------------------------------------------------------------------------
-- Schema change (table + trigger), so it is applied by the integrator, not by
-- the porting agent. Requires 0107 (hris.push_subs, hris.job_guard).
--
-- In the Next.js app every notification is delivered twice by the app itself
-- (src/lib/notify.ts): a bell row in `notifications`, then a web push to the
-- recipient's devices. On the VPS the bell rows are written by hris.notify()
-- inside the database, so the push has to be picked up from there:
--
--   insert into notifications ──trigger──▶ push_outbox ──▶ Rust sender loop
--                                                          (hris.push_claim,
--                                                           every few seconds)
--
-- Rows written by the Next.js app (service-role client) are NOT queued: that
-- app already sent their push itself. So both apps can run side by side
-- without anyone getting a notification twice, and after cutover every bell
-- row is pushed by the Rust API.
--
-- The tag is unique per notification (`<type>:<uuid>`), as in pushNotifications(),
-- so two decisions of the same kind do not replace each other in the tray.
-- =============================================================================

create table if not exists public.push_outbox (
  id          bigint generated always as identity primary key,
  employee_id uuid not null references public.employees (id) on delete cascade,
  title       text not null,
  body        text,
  url         text,
  tag         text,
  -- Seconds the push service may keep trying; also how long a row may wait here.
  ttl         int not null default 86400,
  created_at  timestamptz not null default now()
);

-- Only the SECURITY DEFINER functions below touch it.
alter table public.push_outbox enable row level security;
revoke all on table public.push_outbox from anon, authenticated;

create or replace function hris.push_enqueue() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  -- The Next.js app pushes the rows it writes itself (service role): skip them.
  if coalesce(nullif(current_setting('role', true), ''), 'none') = 'service_role'
     or coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb ->> 'role' = 'service_role' then
    return new;
  end if;
  insert into public.push_outbox (employee_id, title, body, url, tag)
  values (new.employee_id, new.title, new.body, new.href, new.type || ':' || gen_random_uuid());
  return new;
end;
$$;

drop trigger if exists notifications_push on public.notifications;
create trigger notifications_push after insert on public.notifications
  for each row execute function hris.push_enqueue();

-- Takes up to `limit` queued pushes (oldest first) with the recipients'
-- devices, removing them from the queue: at most once, like the best-effort
-- push of the Next.js app. Expired rows are dropped unsent.
-- p = { limit }
create or replace function hris.push_claim(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_out jsonb;
begin
  perform hris.job_guard();
  with picked as (
    select o.id from public.push_outbox o
     order by o.id
     limit least(greatest(coalesce((p ->> 'limit')::int, 50), 1), 500)
     for update skip locked
  ), gone as (
    delete from public.push_outbox o using picked where o.id = picked.id
    returning o.*
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'employeeId', g.employee_id, 'title', g.title, 'body', g.body, 'url', g.url, 'tag', g.tag,
           'ttl', g.ttl, 'subs', hris.push_subs(g.employee_id)) order by g.id), '[]'::jsonb)
    into v_out
    from gone g
   where g.created_at > now() - make_interval(secs => g.ttl);
  return v_out;
end;
$$;

revoke all on function hris.push_enqueue() from public, anon, authenticated;
revoke all on function hris.push_claim(jsonb) from public, anon, authenticated, service_role;
grant execute on function hris.push_claim(jsonb) to hris_app;
