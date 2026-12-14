-- =============================================================================
-- 0107 · Platform for the Rust API: dashboard, nav counts, web push, lupa sandi,
--        scheduled jobs
-- -----------------------------------------------------------------------------
-- Functions only (plus grants): safe to apply while the Next.js app is live.
--
--   Page data      hris.dashboard_self / hris.dashboard_ops / hris.nav_counts
--                  SECURITY INVOKER: what each person sees is decided by RLS,
--                  exactly like the Next.js server components that read with
--                  the user's own Supabase client.
--   Web push       hris.push_subscribe / push_unsubscribe / push_own_subscriptions
--                  SECURITY DEFINER: the Next.js routes write push_subscriptions
--                  with the service-role client; these repeat its rules (the
--                  row always belongs to the caller).
--   System side    hris.push_report, hris.forgot_*, hris.job_*
--                  SECURITY DEFINER, executable by hris_app ONLY. The API calls
--                  them through Db::system (no user session): lupa sandi happens
--                  before sign-in, jobs run without anyone. Each starts with
--                  hris.job_guard(), which refuses to run inside a user request
--                  (hris__api switches to the authenticated role first), so even
--                  a later blanket "grant execute … to authenticated" cannot turn
--                  them into a way around RLS.
--
-- The push outbox (bell notifications from hris.notify → web push) needs a new
-- table and a trigger: see 0107z_schema_push_outbox.sql (not applied here).
-- =============================================================================

-- hris_app is NOINHERIT: it reaches the hris schema only for the functions
-- granted to it directly below (user requests run as `authenticated`).
grant usage on schema hris to hris_app;

-- ---- helpers ----------------------------------------------------------------

-- Refuses to run inside a user request. hris__api always does
-- SET LOCAL ROLE authenticated before running an operation; Db::system never
-- changes role, so there the setting is 'none'.
create or replace function hris.job_guard() returns void
language plpgsql stable set search_path = '' as $$
begin
  if coalesce(nullif(current_setting('role', true), ''), 'none') <> 'none' then
    raise exception 'Access denied: system function' using errcode = '42501';
  end if;
end;
$$;

-- "5 Desember 2026": toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" }).
create or replace function hris.fmt_date_long(d date) returns text
language sql immutable set search_path = '' as $$
  select extract(day from d)::int || ' '
      || (array['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober',
                'November','Desember'])[extract(month from d)::int]
      || ' ' || extract(year from d)::int
$$;

-- Registered devices of one employee, as the push sender needs them.
create or replace function hris.push_subs(p_employee uuid) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('endpoint', s.endpoint, 'p256dh', s.p256dh, 'auth', s.auth)
                            order by s.created_at), '[]'::jsonb)
    from public.push_subscriptions s
   where s.employee_id = p_employee;
$$;

-- Attendance settings as getAttendanceSettings() returns them (defaults for a missing row or team).
create or replace function hris.dashboard_settings_json() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'requirePhoto', coalesce((select require_photo from public.attendance_settings where id = 1), true),
    'requireLocation', coalesce((select require_location from public.attendance_settings where id = 1), true),
    'lateReasonRequired', coalesce((select late_reason_required from public.attendance_settings where id = 1), false),
    'geofences',
      jsonb_build_object(
        'factory', jsonb_build_object('label', 'Pabrik · Bali', 'lat', -8.409518, 'lng', 115.188919, 'radiusM', 50),
        'farm', jsonb_build_object('label', 'Kebun · Bali', 'lat', -8.409518, 'lng', 115.188919, 'radiusM', 50),
        'office', jsonb_build_object('label', 'Kantor · Bali', 'lat', -8.409518, 'lng', 115.188919, 'radiusM', 50))
      || coalesce((select jsonb_object_agg(g.team, jsonb_build_object('label', g.label, 'lat', g.lat, 'lng', g.lng,
                                                                     'radiusM', g.radius_m))
                     from public.team_geofences g
                    where g.team::text in ('factory', 'farm', 'office')), '{}'::jsonb)
  );
$$;

-- ---- page data: /dashboard -----------------------------------------------------

-- Front-line worker home (audience "self"): today's clock state and what the
-- worker submitted that still waits for confirmation. DashboardPage, self branch.
create or replace function hris.dashboard_self() returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_emp uuid := public.my_employee_id();
  v_today date := hris.wita(now())::date;
  e public.employees;
  v_has_manager boolean;
begin
  if v_emp is not null then
    select * into e from public.employees where id = v_emp;
  end if;
  v_has_manager := e.manager_id is not null;
  return jsonb_build_object(
    'today', v_today,
    'settings', hris.dashboard_settings_json(),
    'me', case when e.id is null then null else jsonb_build_object(
      'team', e.team, 'religion', e.religion,
      'workStart', coalesce(left(e.work_start::text, 5), '08:00'),
      'workEnd', coalesce(left(e.work_end::text, 5), '17:00'),
      'workDays', to_jsonb(coalesce(e.work_days, array[1,2,3,4,5]))) end,
    'todayRecord', (select hris.attendance_json(a) from public.attendance a
                     where a.employee_id = v_emp and a.date = v_today),
    'todayApprovals', coalesce((select jsonb_agg(hris.clock_approval_json(c)) from public.clock_approval_requests c
                                 where c.employee_id = v_emp and c.date = v_today and c.status = 'pending'), '[]'::jsonb),
    'holidayToday', (select jsonb_build_object('name', h.name) from public.holidays h
                      where h.date = v_today
                        and (h.type = 'public' or (h.type = 'religious' and h.religion = e.religion))
                      order by h.id limit 1),
    'pending', coalesce((
      select jsonb_agg(x.item order by x.requested_at desc nulls last)
        from (
          select l.requested_at, jsonb_build_object(
                   'id', l.id, 'kind', 'leave', 'subtype', l.type, 'startDate', l.start_date, 'endDate', l.end_date,
                   'requestedAt', l.requested_at,
                   'stage', case when nullif(l.manager_approver, '') is not null then 'hr'
                                 when v_has_manager then 'manager' else 'hr' end) as item
            from public.leave_requests l
           where l.employee_id = v_emp and l.status = 'pending'
          union all
          select o.requested_at, jsonb_build_object(
                   'id', o.id, 'kind', 'overtime', 'subtype', 'overtime', 'startDate', o.date, 'endDate', null,
                   'requestedAt', o.requested_at,
                   'stage', case when nullif(o.manager_approver, '') is not null then 'hr'
                                 when v_has_manager then 'manager' else 'hr' end)
            from public.overtime_requests o
           where o.employee_id = v_emp and o.status = 'pending'
          union all
          select c.requested_at, jsonb_build_object(
                   'id', c.id, 'kind', 'clock', 'subtype', coalesce(c.kind, 'out_of_area'), 'startDate', c.date,
                   'endDate', null, 'requestedAt', c.requested_at, 'stage', 'hr')
            from public.clock_approval_requests c
           where c.employee_id = v_emp and c.status = 'pending'
        ) x), '[]'::jsonb)
  );
end;
$$;

-- HR / ops dashboard: getDashboardData() of the Next.js app, computed here
-- instead of over whole tables in the app server. RLS decides the scope.
create or replace function hris.dashboard_ops() returns jsonb
language sql stable set search_path = '' as $$
with p as (
  select today,
         date_trunc('month', today)::date as m0,
         (date_trunc('month', today) + interval '1 month')::date as m1,
         least(today - 13, date_trunc('month', today)::date) as since
    from (select hris.wita(now())::date as today) d
),
emp as (select e.* from public.employees e),
att as (select a.* from public.attendance a, p where a.date >= p.since),
today_rows as (select a.* from att a, p where a.date = p.today),
month_rows as (select a.* from att a, p where a.date >= p.m0 and a.date < p.m1),
recap as (
  select m.employee_id,
         count(*) filter (where m.status not in ('off', 'holiday')) as working_days,
         count(*) filter (where m.status in ('present', 'late')) as present_days,
         count(*) filter (where m.status = 'absent') as absent_days
    from month_rows m group by m.employee_id
),
ot as (
  select o.employee_id, sum(o.amount) as pay
    from public.overtime_requests o, p
   where o.status = 'approved' and o.date >= p.m0 and o.date < p.m1
   group by o.employee_id
),
unpaid as (
  select l.employee_id, sum(l.days) as days
    from public.leave_requests l, p
   where l.type = 'unpaid' and l.status = 'approved' and l.start_date >= p.m0 and l.start_date < p.m1
   group by l.employee_id
),
-- buildPayslip().netPay per active employee.
pay as (
  select case when e.contract_type = 'parttime' then
           round(coalesce(e.hourly_rate, 0)
                 * (round(case when hris.clock_minutes(e.work_end::text) <= hris.clock_minutes(e.work_start::text) then 8
                               else (hris.clock_minutes(e.work_end::text) - hris.clock_minutes(e.work_start::text)) / 60.0
                          end * coalesce(r.present_days, 0) * 10) / 10))
           + e.allowance + coalesce(ot.pay, 0)
         else
           e.base_salary + e.allowance + coalesce(ot.pay, 0)
           - round(case when coalesce(r.working_days, 0) > 0 then e.base_salary / r.working_days else 0 end
                   * coalesce(r.absent_days, 0))
           - round(e.base_salary / 21 * coalesce(u.days, 0))
         end as net
    from emp e
    left join recap r on r.employee_id = e.id
    left join ot on ot.employee_id = e.id
    left join unpaid u on u.employee_id = e.id
   where e.status = 'active'
),
t as (
  select count(*) filter (where status in ('present', 'late')) as present,
         count(*) filter (where status = 'late') as late,
         count(*) filter (where status in ('leave', 'sick')) as on_leave,
         count(*) filter (where status = 'absent') as absent,
         count(*) filter (where status not in ('off', 'holiday')) as scheduled
    from today_rows
),
trend as (
  select * from (
    select a.date,
           count(*) filter (where a.status in ('present', 'late')) as present,
           count(*) filter (where a.status = 'late') as late,
           count(*) filter (where a.status = 'absent') as absent
      from att a where a.status <> 'off'
     group by a.date order by a.date desc limit 14
  ) x
)
select jsonb_build_object(
  'date', (select today from p),
  'stats', jsonb_build_object(
    'totalEmployees', (select count(*) from emp),
    'activeEmployees', (select count(*) from emp where status = 'active'),
    'presentToday', t.present,
    'lateToday', t.late,
    'onLeaveToday', t.on_leave,
    'absentToday', t.absent,
    'pendingLeave', (select count(*) from public.leave_requests where status = 'pending'),
    'pendingSwap', (select count(*) from public.day_off_in_lieu where status = 'pending'),
    'attendanceRate', case when t.scheduled > 0 then round(t.present * 100.0 / t.scheduled) else 0 end,
    'overtimeHoursMonth', round(coalesce((select sum(overtime_minutes) from month_rows), 0) / 60.0),
    'payrollNetMonth', coalesce((select sum(net) from pay), 0),
    'byTeam', (select jsonb_agg(jsonb_build_object('team', tm, 'count',
                                  (select count(*) from emp where status = 'active' and team::text = tm)) order by o)
                 from unnest(array['factory', 'farm', 'office']) with ordinality as u(tm, o))),
  'trend', coalesce((select jsonb_agg(jsonb_build_object('date', date, 'present', present, 'late', late,
                                                         'absent', absent) order by date) from trend), '[]'::jsonb),
  'today', coalesce((
    select jsonb_agg(jsonb_build_object('record', hris.attendance_json(a), 'employee',
                       jsonb_build_object('id', e.id, 'name', e.name, 'position', coalesce(e.position, ''), 'team', e.team))
                     order by a.id)
      from (select * from today_rows where status <> 'off' and employee_id in (select id from emp)
             order by id limit 6) a
      join emp e on e.id = a.employee_id), '[]'::jsonb),
  'pending', coalesce((
    select jsonb_agg(jsonb_build_object(
             'request', jsonb_build_object('id', l.id, 'employeeId', l.employee_id, 'type', l.type, 'days', l.days,
                                           'startDate', l.start_date, 'status', l.status),
             'employee', case when e.id is null then null else jsonb_build_object('name', e.name) end)
           order by l.requested_at desc)
      from (select * from public.leave_requests where status = 'pending' order by requested_at desc limit 4) l
      left join emp e on e.id = l.employee_id), '[]'::jsonb)
)
from t;
$$;

-- ---- nav badges: GET /api/nav-counts ------------------------------------------

-- Unread bell count plus getActionCounts(): pending items this person can act on.
create or replace function hris.nav_counts() returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_emp uuid := public.my_employee_id();
  v_all boolean := public.has_perm('employees.manage');
  v_leave boolean := v_all or public.has_perm('leave.approve');
  v_att boolean := v_all or public.has_perm('attendance.manage');
  v_team text;
  v_unread int;
  v_leave_n int := 0;
  v_ot_n int := 0;
  v_att_n int := 0;
begin
  select count(*) into v_unread from public.notifications where read = false;
  if v_leave or v_att then
    select e.team::text into v_team from public.employees e where e.id = v_emp;
  end if;
  if v_leave then
    -- HR/admin: everything; a manager: their own team, never themselves.
    select count(*) into v_leave_n
      from public.leave_requests l
      left join public.employees e on e.id = l.employee_id
     where l.status = 'pending'
       and (v_all or (v_team is not null and l.employee_id is distinct from v_emp and e.team::text = v_team));
    select count(*) into v_ot_n
      from public.overtime_requests o
      left join public.employees e on e.id = o.employee_id
     where o.status = 'pending'
       and (v_all or (v_team is not null and o.employee_id is distinct from v_emp and e.team::text = v_team));
  end if;
  if v_att then
    select count(*) into v_att_n from public.clock_approval_requests where status = 'pending';
  end if;
  return jsonb_build_object('unread', v_unread,
    'counts', jsonb_build_object('/leave', v_leave_n, '/overtime', v_ot_n, '/attendance', v_att_n));
end;
$$;

-- ---- web push: /api/push/* ----------------------------------------------------

-- POST /api/push/subscribe: stores this device for the caller (upsert on endpoint).
-- DEFINER like the Next.js route's service-role upsert: a device that moves to
-- another account is taken over instead of being refused by RLS.
create or replace function hris.push_subscribe(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then return jsonb_build_object('_status', 401, 'error', 'unauthorized'); end if;
  if coalesce(p ->> 'endpoint', '') = '' or coalesce(p ->> 'p256dh', '') = '' or coalesce(p ->> 'auth', '') = '' then
    return jsonb_build_object('_status', 400, 'error', 'missing_subscription');
  end if;
  begin
    insert into public.push_subscriptions (employee_id, user_id, endpoint, p256dh, auth, user_agent)
    values (public.my_employee_id(), v_uid, p ->> 'endpoint', p ->> 'p256dh', p ->> 'auth', nullif(p ->> 'userAgent', ''))
    on conflict (endpoint) do update
      set employee_id = excluded.employee_id, user_id = excluded.user_id, p256dh = excluded.p256dh,
          auth = excluded.auth, user_agent = excluded.user_agent;
  exception when others then
    return jsonb_build_object('_status', 500, 'error', 'save_failed');
  end;
  return jsonb_build_object('_status', 201, 'ok', true);
end;
$$;

-- DELETE /api/push/subscribe: forgets a device by its endpoint (as the Next.js route).
create or replace function hris.push_unsubscribe(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(p ->> 'endpoint', '') = '' then
    return jsonb_build_object('_status', 400, 'error', 'missing_endpoint');
  end if;
  delete from public.push_subscriptions where endpoint = p ->> 'endpoint';
  return jsonb_build_object('ok', true);
end;
$$;

-- POST /api/push/send: the caller's own devices (by employee, as sendPushToEmployees()).
create or replace function hris.push_own_subscriptions() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('employeeId', public.my_employee_id(),
                            'subs', case when public.my_employee_id() is null then '[]'::jsonb
                                         else hris.push_subs(public.my_employee_id()) end);
$$;

-- After a send: prune dead endpoints (404/410) and keep the push_log trail.
-- p = { dead: [endpoint], logs: [{ employeeId, tag, title, sent, failed, error }] }
create or replace function hris.push_report(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_dead int := 0;
begin
  perform hris.job_guard();
  delete from public.push_subscriptions
   where endpoint in (select jsonb_array_elements_text(coalesce(p -> 'dead', '[]'::jsonb)));
  get diagnostics v_dead = row_count;
  insert into public.push_log (employee_id, tag, title, sent, failed, error)
  select nullif(l ->> 'employeeId', '')::uuid, l ->> 'tag', l ->> 'title',
         coalesce((l ->> 'sent')::int, 0), coalesce((l ->> 'failed')::int, 0), l ->> 'error'
    from jsonb_array_elements(coalesce(p -> 'logs', '[]'::jsonb)) l;
  return jsonb_build_object('ok', true, 'pruned', v_dead);
end;
$$;

-- ---- lupa sandi: /api/auth/forgot/* -------------------------------------------
-- The code itself never reaches the database: the API hashes it (with the same
-- pepper as the Next.js app, so either app can verify a code from the other).

-- Issues a reset code for an existing account: 10 minutes, 45-second resend
-- cooldown, older unconsumed codes dropped. { issued: false } for an unknown
-- address or inside the cooldown (the route answers ok either way).
create or replace function hris.forgot_issue(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(btrim(coalesce(p ->> 'email', '')));
  v_last timestamptz;
begin
  perform hris.job_guard();
  if v_email = '' or coalesce(p ->> 'codeHash', '') = '' then
    return jsonb_build_object('issued', false);
  end if;
  if not exists (select 1 from auth.users u where lower(u.email) = v_email and u.deleted_at is null) then
    return jsonb_build_object('issued', false);
  end if;
  select max(created_at) into v_last from public.password_reset_codes where email = v_email;
  if v_last is not null and v_last > now() - interval '45 seconds' then
    return jsonb_build_object('issued', false);
  end if;
  delete from public.password_reset_codes where email = v_email and consumed = false;
  insert into public.password_reset_codes (email, code_hash, expires_at)
  values (v_email, p ->> 'codeHash', now() + interval '10 minutes');
  return jsonb_build_object('issued', true);
end;
$$;

-- Drops the unconsumed codes of an address (the e-mail could not be sent).
create or replace function hris.forgot_discard(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform hris.job_guard();
  delete from public.password_reset_codes
   where email = lower(btrim(coalesce(p ->> 'email', ''))) and consumed = false;
  return jsonb_build_object('ok', true);
end;
$$;

-- checkCode(): the latest unconsumed code, unexpired, fewer than 5 wrong tries.
-- A wrong code counts as a try. Valid → { valid, id, userId }.
create or replace function hris.forgot_check(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(btrim(coalesce(p ->> 'email', '')));
  r record;
begin
  perform hris.job_guard();
  select c.id, c.code_hash, c.expires_at, c.attempts into r
    from public.password_reset_codes c
   where c.email = v_email and c.consumed = false
   order by c.created_at desc limit 1
   for update;
  if not found or r.expires_at < now() or r.attempts >= 5 then
    return jsonb_build_object('valid', false);
  end if;
  if r.code_hash is distinct from (p ->> 'codeHash') then
    update public.password_reset_codes set attempts = r.attempts + 1 where id = r.id;
    return jsonb_build_object('valid', false);
  end if;
  return jsonb_build_object('valid', true, 'id', r.id,
    'userId', (select u.id from auth.users u where lower(u.email) = v_email and u.deleted_at is null
                order by u.created_at limit 1));
end;
$$;

-- Marks a code used once the new password is set.
create or replace function hris.forgot_consume(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform hris.job_guard();
  update public.password_reset_codes set consumed = true where id = (p ->> 'id')::uuid;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---- scheduled jobs -------------------------------------------------------------

-- cleanup-storage: object names older than the cut-off in one of the two
-- swept buckets (selfies after 90 days, receipt scratch files after 1 hour).
-- p = { bucket, olderThanSeconds, limit }
create or replace function hris.job_storage_expired(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_bucket text := p ->> 'bucket';
  v_names jsonb;
begin
  perform hris.job_guard();
  if v_bucket not in ('attendance-selfies', 'receipt-temp') then
    raise exception 'bucket not swept: %', v_bucket;
  end if;
  select coalesce(jsonb_agg(s.name), '[]'::jsonb) into v_names
    from (select o.name from storage.objects o
           where o.bucket_id = v_bucket
             and o.created_at < now() - make_interval(secs => (p ->> 'olderThanSeconds')::int)
           limit least(coalesce((p ->> 'limit')::int, 500), 1000)) s;
  return jsonb_build_object('names', v_names);
end;
$$;

-- clock-reminders (every 5 minutes, WITA): clock-in reminder 15 minutes before
-- work_start for whoever has not clocked in; clock-out reminder at/after
-- work_end for whoever is still clocked in. Off days and public holidays are
-- skipped; clock_reminders makes each (employee, date, kind) fire once, even if
-- two instances run. Returns the people to remind with their devices.
create or replace function hris.job_clock_reminders() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamp := hris.wita(now());
  v_today date := v_now::date;
  v_dow int := extract(dow from v_now)::int;
  v_min int := extract(hour from v_now)::int * 60 + extract(minute from v_now)::int;
  v_lo int := v_min - 10;
  v_in uuid[];
  v_out uuid[];
  v_in_json jsonb;
  v_out_json jsonb;
begin
  perform hris.job_guard();
  if exists (select 1 from public.holidays where date = v_today and type = 'public') then
    return jsonb_build_object('ok', true, 'skipped', 'public_holiday', 'in', '[]'::jsonb, 'out', '[]'::jsonb);
  end if;

  with cand as (
    select e.id,
           hris.clock_minutes(coalesce(e.work_start::text, '08:00')) - 15 as in_t,
           hris.clock_minutes(coalesce(e.work_end::text, '17:00')) as out_t,
           a.clock_in, a.clock_out
      from public.employees e
      left join public.attendance a on a.employee_id = e.id and a.date = v_today
     where e.status = 'active'
       and v_dow = any(coalesce(e.work_days, array[1,2,3,4,5]))
  )
  select array_agg(id) filter (where in_t > v_lo and in_t <= v_min and clock_in is null),
         array_agg(id) filter (where out_t > v_lo and out_t <= v_min and clock_in is not null and clock_out is null)
    into v_in, v_out
    from cand;

  with ins as (
    insert into public.clock_reminders (employee_id, date, kind)
    select x, v_today, 'in' from unnest(coalesce(v_in, '{}')) x
    on conflict do nothing
    returning employee_id
  )
  select coalesce(jsonb_agg(jsonb_build_object('employeeId', employee_id, 'subs', hris.push_subs(employee_id))), '[]'::jsonb)
    into v_in_json from ins;

  with ins as (
    insert into public.clock_reminders (employee_id, date, kind)
    select x, v_today, 'out' from unnest(coalesce(v_out, '{}')) x
    on conflict do nothing
    returning employee_id
  )
  select coalesce(jsonb_agg(jsonb_build_object('employeeId', employee_id, 'subs', hris.push_subs(employee_id))), '[]'::jsonb)
    into v_out_json from ins;

  return jsonb_build_object('ok', true, 'nowMin', v_min,
    'inCandidates', coalesce(cardinality(v_in), 0), 'outCandidates', coalesce(cardinality(v_out), 0),
    'in', v_in_json, 'out', v_out_json);
end;
$$;

-- contract-reminders (daily): probation and PKWT contracts ending within 60
-- days get one reminder per milestone (H-60/30/14/7/1, the tightest that
-- applies): a bell notification for HR (to act) and for the employee (info),
-- marked in contract_reminders in the same transaction. Returns the e-mails to
-- send; push follows the bell rows through the outbox (0107z).
create or replace function hris.job_contract_reminders() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  -- Same as the Next.js route: today in UTC+8.
  v_today date := (now() + interval '8 hours')::date;
  c record;
  v_days int;
  v_milestone int;
  v_count int := 0;
  v_processed int := 0;
  v_name text;
  v_when text;
  v_left text;
  v_probation boolean;
  v_hr_title text;
  v_hr_body text;
  v_emp_title text;
  v_emp_body text;
  v_emails jsonb := '[]'::jsonb;
  h record;
begin
  perform hris.job_guard();
  -- One run at a time; the claim below already makes each reminder fire once.
  perform pg_advisory_xact_lock(hashtext('hris.job_contract_reminders'));

  for c in
    select ec.id, ec.employee_id, ec.type, ec.end_date, e.name, e.email
      from public.employee_contracts ec
      left join public.employees e on e.id = ec.employee_id
     where ec.status = 'active' and ec.type in ('probation', 'pkwt')
       and ec.end_date >= v_today and ec.end_date <= v_today + 60
     order by ec.end_date, ec.id
  loop
    v_count := v_count + 1;
    v_days := c.end_date - v_today;
    select min(m) into v_milestone from unnest(array[1, 7, 14, 30, 60]) m where v_days <= m;
    continue when v_milestone is null;

    insert into public.contract_reminders (contract_id, milestone) values (c.id, v_milestone)
    on conflict (contract_id, milestone) do nothing;
    continue when not found;

    v_name := coalesce(c.name, 'Karyawan');
    v_when := hris.fmt_date_long(c.end_date);
    v_left := case when v_days <= 0 then 'hari ini' when v_days = 1 then 'besok (1 hari lagi)'
                   else v_days || ' hari lagi' end;
    v_probation := c.type = 'probation';
    v_hr_title := case when v_probation then 'Masa percobaan akan berakhir' else 'Kontrak PKWT akan berakhir' end;
    v_hr_body := case when v_probation
      then 'Masa percobaan ' || v_name || ' berakhir ' || v_when || ' — ' || v_left || '. Tinjau untuk pengangkatan PKWTT.'
      else 'Kontrak PKWT ' || v_name || ' berakhir ' || v_when || ' — ' || v_left || '. Proses keputusan perpanjangan kontrak.' end;
    v_emp_title := case when v_probation then 'Masa percobaanmu akan berakhir' else 'Kontrak kerjamu akan berakhir' end;
    v_emp_body := case when v_probation
      then 'Masa percobaanmu berakhir ' || v_when || ' — ' || v_left || '. HR akan meninjau status kepegawaianmu.'
      else 'Kontrak kerjamu berakhir ' || v_when || ' — ' || v_left || '. HR akan menghubungimu terkait perpanjangan.' end;

    perform hris.notify(array(select r.employee_id from public.hr_recipient_employees() r
                               where r.employee_id is distinct from c.employee_id),
                        'contract', 'pending', v_hr_title, v_hr_body, '/employees');
    if c.employee_id is not null then
      perform hris.notify(array[c.employee_id], 'contract', 'pending', v_emp_title, v_emp_body, '/profile');
    end if;

    for h in select r.employee_id, r.email from public.hr_recipient_employees() r
              where coalesce(r.email, '') <> '' and r.employee_id is distinct from c.employee_id
    loop
      v_emails := v_emails || jsonb_build_object('to', h.email, 'subject', v_hr_title || ' — ' || v_name,
        'heading', v_hr_title, 'message', v_hr_body, 'cta', true);
    end loop;
    if coalesce(c.email, '') <> '' then
      v_emails := v_emails || jsonb_build_object('to', c.email, 'subject', v_emp_title,
        'heading', v_emp_title, 'message', v_emp_body, 'cta', false);
    end if;
    v_processed := v_processed + 1;
  end loop;

  return jsonb_build_object('ok', true, 'today', v_today, 'contracts', v_count, 'processed', v_processed,
                            'emails', v_emails);
end;
$$;

-- holiday-greetings (daily, 07:00 WITA): tomorrow's holidays and who should be
-- greeted: every active employee with an e-mail for a public holiday, only
-- those of the same religion for a religious one, minus those already greeted.
-- p = { date? } (YYYY-MM-DD; default tomorrow, WITA)
create or replace function hris.job_holiday_targets(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_target date := coalesce(nullif(p ->> 'date', '')::date, hris.wita(now())::date + 1);
begin
  perform hris.job_guard();
  return jsonb_build_object('target', v_target, 'holidays', coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', h.id, 'date', h.date, 'name', h.name, 'type', h.type, 'religion', h.religion,
             'audience', (select count(*) from public.employees e
                           where e.status = 'active' and coalesce(e.email, '') like '%@%'
                             and (h.type <> 'religious' or e.religion is not distinct from h.religion)),
             'skipped', (select count(*) from public.holiday_greeting_log g where g.holiday_id = h.id),
             'targets', coalesce((
               select jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name, 'email', e.email) order by e.name)
                 from public.employees e
                where e.status = 'active' and coalesce(e.email, '') like '%@%'
                  and (h.type <> 'religious' or e.religion is not distinct from h.religion)
                  and not exists (select 1 from public.holiday_greeting_log g
                                   where g.holiday_id = h.id and g.employee_id = e.id)), '[]'::jsonb))
           order by h.id)
      from public.holidays h where h.date = v_target), '[]'::jsonb));
end;
$$;

-- Claims one greeting before it is sent, so two instances never send it twice.
-- p = { holidayId, employeeId, release? }: release=true gives the claim back
-- (the e-mail failed), as the Next.js route only logged after a successful send.
create or replace function hris.job_holiday_claim(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform hris.job_guard();
  if coalesce((p ->> 'release')::boolean, false) then
    delete from public.holiday_greeting_log
     where holiday_id = (p ->> 'holidayId')::uuid and employee_id = (p ->> 'employeeId')::uuid;
    return jsonb_build_object('claimed', false);
  end if;
  insert into public.holiday_greeting_log (holiday_id, employee_id)
  values ((p ->> 'holidayId')::uuid, (p ->> 'employeeId')::uuid)
  on conflict (holiday_id, employee_id) do nothing;
  return jsonb_build_object('claimed', found);
end;
$$;

-- ---- grants ----------------------------------------------------------------------

revoke all on function hris.job_guard() from public, anon;
revoke all on function hris.fmt_date_long(date) from public, anon;
revoke all on function hris.push_subs(uuid) from public, anon, authenticated;
revoke all on function hris.dashboard_settings_json() from public, anon;
revoke all on function hris.dashboard_self() from public, anon;
revoke all on function hris.dashboard_ops() from public, anon;
revoke all on function hris.nav_counts() from public, anon;
revoke all on function hris.push_subscribe(jsonb) from public, anon;
revoke all on function hris.push_unsubscribe(jsonb) from public, anon;
revoke all on function hris.push_own_subscriptions() from public, anon;
grant execute on function hris.job_guard(), hris.fmt_date_long(date), hris.dashboard_settings_json(),
  hris.dashboard_self(), hris.dashboard_ops(), hris.nav_counts(), hris.push_subscribe(jsonb),
  hris.push_unsubscribe(jsonb), hris.push_own_subscriptions() to authenticated;

-- System side: the API's own role only.
revoke all on function hris.push_report(jsonb), hris.forgot_issue(jsonb), hris.forgot_discard(jsonb),
  hris.forgot_check(jsonb), hris.forgot_consume(jsonb), hris.job_storage_expired(jsonb),
  hris.job_clock_reminders(), hris.job_contract_reminders(), hris.job_holiday_targets(jsonb),
  hris.job_holiday_claim(jsonb)
  from public, anon, authenticated, service_role;
grant execute on function hris.push_report(jsonb), hris.forgot_issue(jsonb), hris.forgot_discard(jsonb),
  hris.forgot_check(jsonb), hris.forgot_consume(jsonb), hris.job_storage_expired(jsonb),
  hris.job_clock_reminders(), hris.job_contract_reminders(), hris.job_holiday_targets(jsonb),
  hris.job_holiday_claim(jsonb), hris.push_unsubscribe(jsonb)
  to hris_app;
