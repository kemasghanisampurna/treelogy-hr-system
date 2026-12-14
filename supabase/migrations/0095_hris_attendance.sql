-- =============================================================================
-- 0095 · Attendance for the Rust API, plus HR features A1 and A3
-- -----------------------------------------------------------------------------
-- The Rust API serves /api/attendance/* at the same addresses and with the same
-- answers as the Next.js route handlers, so the attendance components (and the
-- offline clock queue, which keys on HTTP status) are used unchanged. Each
-- route is one function here; a reply may carry `_status`, which the API turns
-- into the HTTP status and strips.
--
-- A1 · Late reason. `attendance.late_reason` keeps why someone was late: the
--      note of an approved out-of-area clock-in (until now it vanished once the
--      request left "pending"), or the reason typed at a late clock-in.
--      Existing approved requests are backfilled.
-- A3 · Corrections never overwrite the original. Every UPDATE or DELETE on
--      `attendance` is copied to `attendance_revisions` (append-only) by a
--      trigger, so changes made through the Next.js app are recorded as well.
--
-- Also fixed (VPS only): clock-out on an off day while the request still waits
-- for HR now stores `clock_out_at`. In the Next.js app that update is refused
-- by RLS (HR-only) without anyone noticing, so the off-day hours were lost.
-- =============================================================================

-- ---- A1 / A3 schema ---------------------------------------------------------

alter table public.attendance add column if not exists late_reason text;
alter table public.attendance_settings add column if not exists late_reason_required boolean not null default false;

create table if not exists public.attendance_revisions (
  id            uuid primary key default gen_random_uuid(),
  attendance_id uuid not null,
  employee_id   uuid not null,
  date          date not null,
  op            text not null check (op in ('update', 'delete')),
  -- clock_in / clock_out: the employee's own clock filling an empty time;
  -- correction: anything else (status, times, deletion, HR edits).
  kind          text not null check (kind in ('clock_in', 'clock_out', 'correction')),
  old_row       jsonb not null,
  new_row       jsonb,
  changed_by    uuid,
  changed_by_name text,
  reason        text,
  changed_at    timestamptz not null default now()
);
create index if not exists attendance_revisions_emp_date on public.attendance_revisions (employee_id, date);
create index if not exists attendance_revisions_attendance on public.attendance_revisions (attendance_id);

alter table public.attendance_revisions enable row level security;
drop policy if exists "read attendance revisions" on public.attendance_revisions;
create policy "read attendance revisions" on public.attendance_revisions
  for select to authenticated using (public.is_hr() or employee_id = public.my_employee_id());
-- No insert/update/delete policy: rows are written by the trigger only.

create schema if not exists hris;

create or replace function hris.attendance_audit() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_kind text := 'correction';
  v_old jsonb := to_jsonb(old);
  v_new jsonb := case when tg_op = 'UPDATE' then to_jsonb(new) end;
  v_uid uuid := auth.uid();
begin
  if tg_op = 'UPDATE' then
    if v_old = v_new then
      return new;
    end if;
    -- The normal day: clock-in fills an empty row, clock-out completes it.
    if old.clock_in is null and new.clock_in is not null
       and (v_old - array['clock_in','status','late_minutes','late_reason','source','clock_in_lat','clock_in_lng',
                          'clock_in_distance_m','clock_in_photo','clock_in_adjusted','clock_out','clock_out_lat',
                          'clock_out_lng','clock_out_distance_m','clock_out_photo','overtime_minutes'])
         = (v_new - array['clock_in','status','late_minutes','late_reason','source','clock_in_lat','clock_in_lng',
                          'clock_in_distance_m','clock_in_photo','clock_in_adjusted','clock_out','clock_out_lat',
                          'clock_out_lng','clock_out_distance_m','clock_out_photo','overtime_minutes']) then
      v_kind := 'clock_in';
    elsif old.clock_out is null and new.clock_out is not null
       and (v_old - array['clock_out','overtime_minutes','clock_out_lat','clock_out_lng','clock_out_distance_m',
                          'clock_out_photo','clock_out_adjusted'])
         = (v_new - array['clock_out','overtime_minutes','clock_out_lat','clock_out_lng','clock_out_distance_m',
                          'clock_out_photo','clock_out_adjusted']) then
      v_kind := 'clock_out';
    end if;
  end if;

  insert into public.attendance_revisions (attendance_id, employee_id, date, op, kind, old_row, new_row,
                                           changed_by, changed_by_name, reason)
  values (old.id, old.employee_id, old.date, lower(tg_op), v_kind, v_old, v_new, v_uid,
          (select e.name from public.profiles p join public.employees e on e.id = p.employee_id where p.id = v_uid),
          nullif(current_setting('hris.reason', true), ''));
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

drop trigger if exists attendance_audit on public.attendance;
create trigger attendance_audit after update or delete on public.attendance
  for each row execute function hris.attendance_audit();

-- A1 backfill: late clock-ins approved by HR keep the reason the employee gave.
update public.attendance a
   set late_reason = c.note
  from public.clock_approval_requests c
 where c.employee_id = a.employee_id and c.date = a.date and c.direction = 'in'
   and c.kind = 'out_of_area' and c.status = 'approved'
   and nullif(btrim(c.note), '') is not null
   and a.late_minutes > 0 and a.late_reason is null;
-- (The backfill above is an UPDATE, so it is itself recorded as a revision of kind "correction"
--  with reason null and no author: that is the honest trail of this migration.)

-- ---- helpers ----------------------------------------------------------------

create or replace function hris.wita(ts timestamptz) returns timestamp
language sql immutable set search_path = '' as $$ select ts at time zone 'Asia/Makassar' $$;

create or replace function hris.wita_minutes(ts timestamptz) returns int
language sql immutable set search_path = '' as $$
  select extract(hour from ts at time zone 'Asia/Makassar')::int * 60 + extract(minute from ts at time zone 'Asia/Makassar')::int
$$;

create or replace function hris.wita_hhmm(ts timestamptz) returns text
language sql immutable set search_path = '' as $$ select to_char(ts at time zone 'Asia/Makassar', 'HH24:MI') $$;

-- Minutes since midnight of a "HH:MM[:SS]" text or time value.
create or replace function hris.clock_minutes(t text) returns int
language sql immutable set search_path = '' as $$
  select split_part(t, ':', 1)::int * 60 + split_part(t, ':', 2)::int
$$;

-- "05 Des 2026": formatDate(…, "short") of the web app.
create or replace function hris.fmt_date(d date) returns text
language sql immutable set search_path = '' as $$
  select to_char(d, 'DD') || ' '
      || (array['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agu','Sep','Okt','Nov','Des'])[extract(month from d)::int]
      || ' ' || to_char(d, 'YYYY')
$$;

create or replace function hris.distance_m(lat1 float8, lng1 float8, lat2 float8, lng2 float8) returns int
language sql immutable set search_path = '' as $$
  select round(6371000 * 2 * atan2(sqrt(a), sqrt(1 - a)))::int
    from (select power(sin(radians(lat2 - lat1) / 2), 2)
               + cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2) as a) s
$$;

create or replace function hris.attendance_json(a public.attendance) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', a.id, 'employeeId', a.employee_id, 'date', a.date, 'shiftId', a.shift_id,
    'clockIn', a.clock_in, 'clockOut', a.clock_out, 'status', a.status,
    'lateMinutes', coalesce(a.late_minutes, 0), 'overtimeMinutes', coalesce(a.overtime_minutes, 0),
    'source', a.source,
    'clockInLat', a.clock_in_lat, 'clockInLng', a.clock_in_lng, 'clockInDistanceM', a.clock_in_distance_m,
    'clockInPhoto', a.clock_in_photo, 'clockInAdjusted', coalesce(a.clock_in_adjusted, false),
    'clockOutAdjusted', coalesce(a.clock_out_adjusted, false),
    'clockOutLat', a.clock_out_lat, 'clockOutLng', a.clock_out_lng, 'clockOutDistanceM', a.clock_out_distance_m,
    'clockOutPhoto', a.clock_out_photo, 'offDayChoice', a.off_day_choice,
    'lateReason', a.late_reason
  );
$$;

create or replace function hris.clock_approval_json(c public.clock_approval_requests) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', c.id, 'employeeId', c.employee_id, 'date', c.date, 'direction', c.direction,
    'requestedAt', c.requested_at, 'lat', c.lat, 'lng', c.lng, 'distanceM', c.distance_m,
    'photoPath', c.photo_path, 'note', c.note, 'status', c.status, 'approver', c.approver,
    'rejectionReason', c.rejection_reason, 'decidedAt', c.decided_at,
    'kind', coalesce(c.kind, 'out_of_area'), 'offDayChoice', c.off_day_choice, 'clockOutAt', c.clock_out_at
  );
$$;

-- HR (and admins) of the company, except the requester: notifyHr() of the web app.
create or replace function hris.notify_hr(p_requester uuid, p_type text, p_title text, p_body text, p_href text)
returns void language sql security definer set search_path = '' as $$
  select hris.notify(array(select h.employee_id from public.hr_employees(p_requester) h),
                     p_type, 'pending', p_title, p_body, p_href);
$$;

-- Adds `p_delta` days to an employee's tabungan libur (never below zero). HR only.
create or replace function hris.adjust_tabungan(p_employee uuid, p_delta int) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_hr() then raise exception 'forbidden_or_failed'; end if;
  insert into public.leave_balances (employee_id, tabungan_libur)
  values (p_employee, greatest(0, p_delta))
  on conflict (employee_id) do update
    set tabungan_libur = greatest(0, coalesce(public.leave_balances.tabungan_libur, 0) + p_delta);
end;
$$;

-- Overtime for work on an off day, once per (employee, date): recordOffDayOvertime().
create or replace function hris.record_off_day_overtime(p_employee uuid, p_date date, p_start timestamptz,
                                                        p_end timestamptz, p_approver text) returns boolean
language plpgsql set search_path = '' as $$
declare
  v_mins int := hris.wita_minutes(p_end) - hris.wita_minutes(p_start);
  v_hours numeric;
  v_type text;
  v_rate numeric;
  v_pay numeric;
  e record;
begin
  if v_mins <= 0 then return false; end if;
  if exists (select 1 from public.overtime_requests where employee_id = p_employee and date = p_date) then
    return false;
  end if;
  select base_salary, hourly_rate, contract_type into e from public.employees where id = p_employee;
  v_hours := round(v_mins / 60.0 * 100) / 100;
  v_type := case when e.contract_type in ('pkwtt', 'parttime') then e.contract_type else 'pkwt' end;
  v_rate := case when v_type = 'parttime' then round(coalesce(e.hourly_rate, 0))
                 else round(coalesce(e.base_salary, 0) / 160.0) end;
  v_pay := case when v_type = 'pkwtt'
                then v_rate * 1.5 * least(v_hours, 1) + v_rate * 2 * greatest(v_hours - 1, 0)
                else v_rate * v_hours end;
  insert into public.overtime_requests (employee_id, date, start_time, end_time, hours, reason, rate_per_hour,
                                        amount, contract_type, status, approver)
  values (p_employee, p_date, hris.wita_hhmm(p_start)::time, hris.wita_hhmm(p_end)::time, v_hours,
          'Kerja di hari libur (disetujui HR)', v_rate, round(v_pay), v_type, 'approved', p_approver);
  return true;
exception when others then
  return false;
end;
$$;

-- The employee records the clock-out of their own off-day request (RLS lets only HR update requests).
create or replace function hris.set_off_day_clock_out(p_request uuid, p_at timestamptz) returns void
language sql security definer set search_path = '' as $$
  update public.clock_approval_requests
     set clock_out_at = p_at
   where id = p_request and kind = 'off_day' and employee_id = public.my_employee_id();
$$;

-- ---- POST /api/attendance/clock ---------------------------------------------
-- The API removes the photo from the body (it uploads it afterwards to the
-- returned `_photoPath`) and sends `hasPhoto` instead.

create or replace function hris.attendance_clock(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_emp uuid := public.my_employee_id();
  e record;
  v_dir text := case when p ->> 'direction' = 'out' then 'out' else 'in' end;
  v_server timestamptz := clock_timestamp();
  v_at timestamptz;
  v_adjusted boolean := false;
  v_client timestamptz;
  v_date date;
  v_off boolean;
  v_req_loc boolean := true;
  v_req_photo boolean := true;
  v_req_reason boolean := false;
  v_has_photo boolean := coalesce((p ->> 'hasPhoto')::boolean, false);
  v_confirm boolean := coalesce((p ->> 'confirmOutOfRange')::boolean, false);
  v_lat float8;
  v_lng float8;
  v_distance int;
  v_out_of_range boolean := false;
  f record;
  v_photo text;
  v_note text := nullif(btrim(coalesce(p ->> 'note', '')), '');
  v_late int;
  v_ot int;
  v_choice text;
  r record;
begin
  -- The real tap time when believable (offline queue), else the server clock.
  if coalesce(p ->> 'clientTime', '') = '' then
    v_at := v_server;
  else
    begin
      v_client := (p ->> 'clientTime')::timestamptz;
    exception when others then
      v_client := null;
    end;
    if v_client is null or v_server - v_client < interval '-120 seconds' or v_server - v_client > interval '12 hours' then
      v_at := v_server;
      v_adjusted := true;
    else
      v_at := v_client;
    end if;
  end if;
  v_date := hris.wita(v_at)::date;

  -- No employee record: zero rows, so every field of `e` is null (defaults apply).
  select name, work_start::text as work_start, work_end::text as work_end, team, work_days, religion
    into e from public.employees where id = v_emp;

  v_off := not (extract(dow from hris.wita(v_at))::int = any(coalesce(e.work_days, array[1,2,3,4,5])));
  if not v_off then
    v_off := exists (select 1 from public.holidays h
                      where h.date = v_date
                        and (h.type = 'public' or (h.type = 'religious' and h.religion::text = e.religion::text)));
  end if;

  select coalesce(s.require_location, true), coalesce(s.require_photo, true), coalesce(s.late_reason_required, false)
    into v_req_loc, v_req_photo, v_req_reason from public.attendance_settings s where s.id = 1;
  v_req_reason := coalesce(v_req_reason, false);
  v_req_loc := coalesce(v_req_loc, true);
  v_req_photo := coalesce(v_req_photo, true);

  if jsonb_typeof(p -> 'lat') = 'number' then v_lat := (p ->> 'lat')::float8; end if;
  if jsonb_typeof(p -> 'lng') = 'number' then v_lng := (p ->> 'lng')::float8; end if;

  if v_req_loc then
    if v_lat is null or v_lng is null then
      return jsonb_build_object('_status', 400, 'error', 'location_required');
    end if;
    select g.lat, g.lng, g.radius_m into f from public.team_geofences g where g.team::text = coalesce(e.team::text, 'office');
    if not found then
      select -8.409518::float8 as lat, 115.188919::float8 as lng, 50 as radius_m into f;
    end if;
    v_distance := hris.distance_m(v_lat, v_lng, f.lat, f.lng);
    if v_distance > f.radius_m then
      if not v_confirm then
        return jsonb_build_object('_status', 403, 'error', 'out_of_range', 'distance', v_distance, 'maxRadius', f.radius_m);
      end if;
      v_out_of_range := true;
    end if;
  end if;

  if v_req_photo and not v_has_photo then
    return jsonb_build_object('_status', 400, 'error', 'photo_required');
  end if;

  -- Already clocked in today: the first clock-in stands, whatever came after.
  if v_dir = 'in' and v_emp is not null then
    select clock_in, clock_out into r from public.attendance where employee_id = v_emp and date = v_date;
    if found and r.clock_in is not null then
      return jsonb_build_object('ok', true, 'recorded', true, 'duplicate', true, 'clockIn', r.clock_in,
        'clockOut', r.clock_out, 'distance', v_distance, 'lateMinutes', null, 'overtimeMinutes', null,
        'timeAdjusted', false);
    end if;
  end if;

  if v_has_photo then
    v_photo := v_uid::text || '/' || v_date::text || '-' || v_dir || case when v_confirm then '-oor' else '' end || '.jpg';
  end if;

  -- Outside the area, confirmed: a request for HR, not an attendance record.
  if v_out_of_range then
    if v_emp is null then return jsonb_build_object('_status', 400, 'error', 'no_employee'); end if;
    begin
      insert into public.clock_approval_requests (employee_id, date, direction, lat, lng, distance_m, photo_path, note)
      values (v_emp, v_date, v_dir, v_lat, v_lng, v_distance, v_photo, v_note);
      if e.team is not null then
        perform hris.notify_hr(v_emp, 'attendance', coalesce(e.name, 'Karyawan') || ' clock-' || v_dir || ' di luar area',
          hris.fmt_date(v_date) || ' · ' || case when v_distance is null then '' else v_distance || ' m dari lokasi · ' end
            || 'perlu konfirmasi Anda', '/attendance');
      end if;
    exception when unique_violation then
      null; -- the same request is already waiting: idempotent
    end;
    return jsonb_build_object('ok', true, 'pending', true, 'distance', v_distance, '_photoPath', v_photo);
  end if;

  -- Off day: held for HR with the swap/overtime choice.
  if v_off and v_emp is not null then
    if v_dir = 'in' then
      v_choice := case when p ->> 'offDayChoice' = 'overtime' then 'overtime' else 'swap' end;
      begin
        insert into public.clock_approval_requests (employee_id, date, direction, kind, off_day_choice, requested_at,
                                                    lat, lng, distance_m, photo_path, note)
        values (v_emp, v_date, 'in', 'off_day', v_choice, v_at, v_lat, v_lng, v_distance, v_photo, v_note);
        if e.team is not null then
          perform hris.notify_hr(v_emp, 'attendance', coalesce(e.name, 'Karyawan') || ' kerja di hari libur',
            hris.fmt_date(v_date) || ' · ' || case when v_choice = 'swap' then 'tukar libur' else 'lembur' end
              || ' · perlu konfirmasi Anda', '/attendance');
        end if;
      exception when unique_violation then
        null;
      end;
      return jsonb_build_object('ok', true, 'pending', true, 'offDay', true, '_photoPath', v_photo);
    end if;

    select id, status, off_day_choice, requested_at into r
      from public.clock_approval_requests
     where employee_id = v_emp and date = v_date and kind = 'off_day'
     order by requested_at desc limit 1;
    if not found then return jsonb_build_object('_status', 400, 'error', 'not_clocked_in'); end if;
    if v_at <= r.requested_at then return jsonb_build_object('_status', 409, 'error', 'clock_out_before_in'); end if;
    perform hris.set_off_day_clock_out(r.id, v_at);
    if r.status <> 'approved' then
      return jsonb_build_object('ok', true, 'pending', true, 'offDay', true);
    end if;
    update public.attendance set clock_out = v_at
     where employee_id = v_emp and date = v_date and clock_in is not null and clock_in < v_at;
    if not found then return jsonb_build_object('_status', 403, 'error', 'attendance_write_failed'); end if;
    if r.off_day_choice = 'overtime' then
      perform hris.record_off_day_overtime(v_emp, v_date, r.requested_at, v_at, null);
    end if;
    return jsonb_build_object('ok', true, 'recorded', true, 'offDay', true);
  end if;

  if v_emp is null then
    return jsonb_build_object('ok', true, 'recorded', false, 'distance', v_distance, 'lateMinutes', null,
                              'overtimeMinutes', null, 'timeAdjusted', v_adjusted);
  end if;

  if v_dir = 'in' then
    v_late := greatest(0, hris.wita_minutes(v_at) - hris.clock_minutes(coalesce(e.work_start, '08:00')));
    -- Never overwrite an existing clock-in, even when two taps race.
    update public.attendance set
      clock_in = v_at, status = case when v_late > 0 then 'late' else 'present' end::public.attendance_status_t,
      late_minutes = v_late, source = 'mobile', clock_in_lat = v_lat, clock_in_lng = v_lng,
      clock_in_distance_m = v_distance, clock_in_photo = v_photo, clock_in_adjusted = v_adjusted,
      late_reason = case when v_late > 0 then nullif(btrim(coalesce(p ->> 'lateReason', '')), '') end,
      clock_out = null, clock_out_lat = null, clock_out_lng = null, clock_out_distance_m = null,
      clock_out_photo = null, overtime_minutes = 0
    where employee_id = v_emp and date = v_date and clock_in is null;
    if not found then
      insert into public.attendance (employee_id, date, clock_in, status, late_minutes, source, clock_in_lat,
                                     clock_in_lng, clock_in_distance_m, clock_in_photo, clock_in_adjusted,
                                     late_reason, overtime_minutes)
      values (v_emp, v_date, v_at, case when v_late > 0 then 'late' else 'present' end::public.attendance_status_t,
              v_late, 'mobile', v_lat, v_lng, v_distance, v_photo, v_adjusted,
              case when v_late > 0 then nullif(btrim(coalesce(p ->> 'lateReason', '')), '') end, 0)
      on conflict (employee_id, date) do nothing;
      if not found then
        select clock_in, clock_out into r from public.attendance where employee_id = v_emp and date = v_date;
        return jsonb_build_object('ok', true, 'recorded', true, 'duplicate', true, 'clockIn', r.clock_in,
          'clockOut', r.clock_out, 'distance', v_distance, 'lateMinutes', null, 'overtimeMinutes', null,
          'timeAdjusted', false);
      end if;
    end if;
    -- A1: a required reason never blocks the clock-in (the offline queue drops a 4xx); the
    -- widget asks for it afterwards and saves it with hris.attendance_set_late_reason.
    return jsonb_build_object('ok', true, 'recorded', true, 'distance', v_distance, 'lateMinutes', v_late,
                              'overtimeMinutes', null, 'timeAdjusted', v_adjusted, '_photoPath', v_photo,
                              'needsLateReason', v_late > 0 and v_req_reason
                                and nullif(btrim(coalesce(p ->> 'lateReason', '')), '') is null);
  end if;

  v_ot := greatest(0, hris.wita_minutes(v_at) - hris.clock_minutes(coalesce(e.work_end, '17:00')));
  update public.attendance set
    clock_out = v_at, overtime_minutes = v_ot, clock_out_lat = v_lat, clock_out_lng = v_lng,
    clock_out_distance_m = v_distance, clock_out_photo = v_photo, clock_out_adjusted = v_adjusted
  where employee_id = v_emp and date = v_date and clock_in is not null and clock_in < v_at;
  if not found then
    select clock_in into r from public.attendance where employee_id = v_emp and date = v_date;
    if found and r.clock_in is not null and r.clock_in >= v_at then
      return jsonb_build_object('_status', 409, 'error', 'clock_out_before_in');
    end if;
    return jsonb_build_object('_status', 400, 'error', 'not_clocked_in');
  end if;
  return jsonb_build_object('ok', true, 'recorded', true, 'distance', v_distance, 'lateMinutes', null,
                            'overtimeMinutes', v_ot, 'timeAdjusted', v_adjusted, '_photoPath', v_photo);
end;
$$;

-- ---- PATCH /api/attendance/approvals ----------------------------------------

create or replace function hris.clock_approval_decide(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_status text := p ->> 'status';
  v_approver text := nullif(btrim(coalesce(p ->> 'approver', '')), '');
  v_reason text := btrim(coalesce(p ->> 'reason', ''));
  prev public.clock_approval_requests;
  d public.clock_approval_requests;
  e record;
  v_out timestamptz;
  v_late int;
  v_ot int;
  v_id uuid;
begin
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'id_required'); end if;
  if v_status is null or v_status not in ('pending', 'approved', 'rejected') then
    return jsonb_build_object('_status', 400, 'error', 'invalid_status');
  end if;
  if v_status = 'rejected' and v_reason = '' then
    return jsonb_build_object('_status', 400, 'error', 'reason_required');
  end if;

  select * into prev from public.clock_approval_requests where id = (p ->> 'id')::uuid;
  if not found then return jsonb_build_object('_status', 404, 'error', 'not_found'); end if;

  update public.clock_approval_requests set
    status = v_status::public.request_status_t,
    approver = v_approver,
    rejection_reason = case when v_status = 'rejected' then v_reason end,
    decided_at = case when v_status = 'pending' then null else now() end
  where id = prev.id
  returning * into d;
  if not found then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;

  -- Newly approved: write the attendance at the time of the REQUEST, not of the approval.
  if prev.status <> 'approved' and v_status = 'approved' then
    perform set_config('hris.reason', 'Persetujuan clock oleh ' || coalesce(v_approver, 'HR'), true);
    select work_start::text as work_start, work_end::text as work_end into e from public.employees where id = prev.employee_id;

    if prev.kind = 'off_day' then
      v_out := prev.clock_out_at;
      if v_out is not null and v_out <= prev.requested_at then v_out := null; end if;
      insert into public.attendance (employee_id, date, clock_in, clock_out, status, late_minutes, off_day_choice,
                                     source, clock_in_lat, clock_in_lng, clock_in_distance_m, clock_in_photo)
      values (prev.employee_id, prev.date, prev.requested_at, v_out, 'present', 0, prev.off_day_choice, 'mobile',
              prev.lat, prev.lng, prev.distance_m, prev.photo_path)
      on conflict (employee_id, date) do update set
        clock_in = excluded.clock_in, clock_out = excluded.clock_out, status = excluded.status,
        late_minutes = excluded.late_minutes, off_day_choice = excluded.off_day_choice, source = excluded.source,
        clock_in_lat = excluded.clock_in_lat, clock_in_lng = excluded.clock_in_lng,
        clock_in_distance_m = excluded.clock_in_distance_m, clock_in_photo = excluded.clock_in_photo;

      if prev.off_day_choice = 'swap' then
        insert into public.tabungan_libur_entries (employee_id, kind, days, event_date, reason, source, status,
                                                   approver, decided_at)
        values (prev.employee_id, 'deposit', 1, prev.date, 'Kerja di hari libur — tukar jadi tabungan libur',
                'attendance', 'approved', v_approver, now());
        perform hris.adjust_tabungan(prev.employee_id, 1);
      elsif prev.off_day_choice = 'overtime' and v_out is not null then
        perform hris.record_off_day_overtime(prev.employee_id, prev.date, prev.requested_at, v_out, v_approver);
      end if;

    elsif prev.direction = 'in' then
      v_late := greatest(0, hris.wita_minutes(prev.requested_at) - hris.clock_minutes(coalesce(e.work_start, '08:00')));
      insert into public.attendance (employee_id, date, clock_in, status, late_minutes, source, clock_in_lat,
                                     clock_in_lng, clock_in_distance_m, clock_in_photo, late_reason)
      values (prev.employee_id, prev.date, prev.requested_at,
              case when v_late > 0 then 'late' else 'present' end::public.attendance_status_t, v_late, 'mobile',
              prev.lat, prev.lng, prev.distance_m, prev.photo_path,
              -- A1: the note the employee sent with a late request stays on the record.
              case when v_late > 0 then nullif(btrim(prev.note), '') end)
      on conflict (employee_id, date) do update set
        clock_in = excluded.clock_in, status = excluded.status, late_minutes = excluded.late_minutes,
        source = excluded.source, clock_in_lat = excluded.clock_in_lat, clock_in_lng = excluded.clock_in_lng,
        clock_in_distance_m = excluded.clock_in_distance_m, clock_in_photo = excluded.clock_in_photo,
        late_reason = excluded.late_reason;

    else
      v_ot := greatest(0, hris.wita_minutes(prev.requested_at) - hris.clock_minutes(coalesce(e.work_end, '17:00')));
      update public.attendance set
        clock_out = prev.requested_at, overtime_minutes = v_ot, clock_out_lat = prev.lat, clock_out_lng = prev.lng,
        clock_out_distance_m = prev.distance_m, clock_out_photo = prev.photo_path
      where employee_id = prev.employee_id and date = prev.date
        and (clock_in is null or clock_in < prev.requested_at)
      returning id into v_id;
      if v_id is null then
        if exists (select 1 from public.attendance where employee_id = prev.employee_id and date = prev.date) then
          return jsonb_build_object('_status', 409, 'error', 'clock_out_before_in');
        end if;
        insert into public.attendance (employee_id, date, status, source, clock_out, overtime_minutes, clock_out_lat,
                                       clock_out_lng, clock_out_distance_m, clock_out_photo)
        values (prev.employee_id, prev.date, 'present', 'mobile', prev.requested_at, v_ot, prev.lat, prev.lng,
                prev.distance_m, prev.photo_path);
      end if;
    end if;
  end if;

  if v_status in ('approved', 'rejected') then
    perform hris.notify(array[d.employee_id], 'attendance', v_status,
      case when d.kind = 'off_day' then 'Kerja di hari libur ' else 'Clock-' || d.direction || ' di luar area ' end
        || case when v_status = 'approved' then 'disetujui' else 'ditolak' end,
      hris.fmt_date(d.date) || case when d.approver is not null then ' · oleh ' || d.approver else '' end
        || case when v_status = 'rejected' and d.rejection_reason is not null then ' · "' || d.rejection_reason || '"' else '' end,
      '/attendance');
  end if;
  return jsonb_build_object('ok', true, 'request', hris.clock_approval_json(d));
end;
$$;

-- ---- GET/POST /api/attendance/bulk (attendance.manage) ----------------------

create or replace function hris.attendance_bulk_read(p jsonb) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_from text := coalesce(p ->> 'from', '');
  v_to text := coalesce(p ->> 'to', '');
begin
  if v_from !~ '^\d{4}-\d{2}-\d{2}$' or v_to !~ '^\d{4}-\d{2}-\d{2}$' or v_from > v_to then
    return jsonb_build_object('_status', 400, 'error', 'bad_range');
  end if;
  if not public.has_perm('attendance.manage') then
    return jsonb_build_object('_status', 403, 'error', 'forbidden');
  end if;
  return jsonb_build_object('ok', true, 'records', coalesce((
    select jsonb_agg(jsonb_build_object('employeeId', a.employee_id, 'date', a.date, 'status', a.status, 'clockIn', a.clock_in))
      from public.attendance a where a.date between v_from::date and v_to::date), '[]'::jsonb));
end;
$$;

create or replace function hris.attendance_bulk(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c jsonb;
  v_up int := 0;
  v_del int := 0;
begin
  if jsonb_typeof(p -> 'changes') <> 'array' or jsonb_array_length(p -> 'changes') = 0 then
    return jsonb_build_object('_status', 400, 'error', 'no_changes');
  end if;
  if jsonb_array_length(p -> 'changes') > 3000 then
    return jsonb_build_object('_status', 400, 'error', 'too_many');
  end if;
  if not public.has_perm('attendance.manage') then
    return jsonb_build_object('_status', 403, 'error', 'forbidden');
  end if;
  for c in select * from jsonb_array_elements(p -> 'changes') loop
    if jsonb_typeof(c -> 'employeeId') <> 'string' or coalesce(c ->> 'date', '') !~ '^\d{4}-\d{2}-\d{2}$'
       or coalesce(c ->> 'status', '') not in ('present', 'late', 'sick', 'leave', 'absent', 'off') then
      return jsonb_build_object('_status', 400, 'error', 'invalid_change');
    end if;
  end loop;

  perform set_config('hris.reason', 'Edit massal', true);
  for c in select * from jsonb_array_elements(p -> 'changes') loop
    if c ->> 'status' = 'off' then
      delete from public.attendance where employee_id = (c ->> 'employeeId')::uuid and date = (c ->> 'date')::date;
      v_del := v_del + 1;
    else
      insert into public.attendance (employee_id, date, status, source, late_minutes)
      values ((c ->> 'employeeId')::uuid, (c ->> 'date')::date, (c ->> 'status')::public.attendance_status_t, 'manual', 0)
      on conflict (employee_id, date) do update
        set status = excluded.status, source = excluded.source, late_minutes = excluded.late_minutes;
      v_up := v_up + 1;
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'upserted', v_up, 'deleted', v_del);
end;
$$;

-- ---- PUT /api/attendance/settings (HR, via RLS) ------------------------------

create or replace function hris.attendance_settings_save(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  t text;
  g jsonb;
begin
  update public.attendance_settings set
    require_photo = coalesce((p ->> 'requirePhoto')::boolean, false),
    require_location = coalesce((p ->> 'requireLocation')::boolean, false),
    late_reason_required = coalesce((p ->> 'lateReasonRequired')::boolean, late_reason_required),
    updated_at = now()
  where id = 1;
  if not found then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;
  foreach t in array array['factory', 'farm', 'office'] loop
    g := p -> 'geofences' -> t;
    if g is not null and jsonb_typeof(g) = 'object' then
      insert into public.team_geofences (team, label, lat, lng, radius_m, updated_at)
      values (t::public.team_t, coalesce(g ->> 'label', ''), (g ->> 'lat')::float8, (g ->> 'lng')::float8,
              greatest(1, round(coalesce(nullif(g ->> 'radiusM', '')::numeric, 50)))::int, now())
      on conflict (team) do update set label = excluded.label, lat = excluded.lat, lng = excluded.lng,
        radius_m = excluded.radius_m, updated_at = excluded.updated_at;
    end if;
  end loop;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---- GET /api/attendance/export ----------------------------------------------

create or replace function hris.attendance_export(p jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_from text := coalesce(p ->> 'from', '');
  v_to text := coalesce(p ->> 'to', '');
begin
  if v_from !~ '^\d{4}-\d{2}-\d{2}$' or v_to !~ '^\d{4}-\d{2}-\d{2}$' then
    return jsonb_build_object('_status', 400, 'error', 'invalid_dates');
  end if;
  if v_from > v_to then return jsonb_build_object('_status', 400, 'error', 'end_before_start'); end if;
  if v_to::date - v_from::date + 1 > 750 then return jsonb_build_object('_status', 400, 'error', 'out_of_range'); end if;
  return jsonb_build_object(
    'ok', true,
    'records', coalesce((select jsonb_agg(hris.attendance_json(a) order by a.id) from public.attendance a
                          where a.date between v_from::date and v_to::date), '[]'::jsonb),
    'overtime', coalesce((select jsonb_agg(jsonb_build_object('employeeId', o.employee_id, 'date', o.date, 'hours', o.hours))
                            from public.overtime_requests o
                           where o.status = 'approved' and o.date between v_from::date and v_to::date), '[]'::jsonb));
end;
$$;

-- ---- Page data: /attendance ----------------------------------------------------

create or replace function hris.attendance_page() returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_emp uuid := public.my_employee_id();
  v_today date := hris.wita(now())::date;
  v_from date := date_trunc('month', v_today)::date;
  v_to date := (date_trunc('month', v_today) + interval '1 month - 1 day')::date;
  v_religion text;
begin
  select religion::text into v_religion from public.employees where id = v_emp;
  return jsonb_build_object(
    'today', v_today,
    'records', coalesce((select jsonb_agg(hris.attendance_json(a) order by a.id) from public.attendance a
                          where a.date between v_from and v_to), '[]'::jsonb),
    'employees', coalesce((select jsonb_agg(jsonb_build_object(
        'id', e.id, 'nik', e.nik, 'name', e.name, 'team', e.team, 'position', coalesce(e.position, ''), 'status', e.status,
        'workStart', coalesce(left(e.work_start::text, 5), '08:00'),
        'workEnd', coalesce(left(e.work_end::text, 5), '17:00'),
        'workDays', to_jsonb(coalesce(e.work_days, array[1,2,3,4,5])), 'religion', e.religion) order by e.name)
        from public.employees e), '[]'::jsonb),
    'settings', jsonb_build_object(
      'requirePhoto', coalesce((select require_photo from public.attendance_settings where id = 1), true),
      'requireLocation', coalesce((select require_location from public.attendance_settings where id = 1), true),
      'lateReasonRequired', coalesce((select late_reason_required from public.attendance_settings where id = 1), false),
      'geofences', coalesce((select jsonb_object_agg(g.team, jsonb_build_object('label', g.label, 'lat', g.lat,
                      'lng', g.lng, 'radiusM', g.radius_m)) from public.team_geofences g), '{}'::jsonb)),
    'pendingApprovals', coalesce((select jsonb_agg(hris.clock_approval_json(c) order by c.requested_at desc)
                                    from public.clock_approval_requests c where c.status = 'pending'), '[]'::jsonb),
    'holidays', coalesce((select jsonb_agg(jsonb_build_object('id', h.id, 'date', h.date, 'name', h.name, 'type', h.type,
                                                              'religion', h.religion) order by h.date)
                            from public.holidays h), '[]'::jsonb),
    'todayRecord', (select hris.attendance_json(a) from public.attendance a where a.employee_id = v_emp and a.date = v_today),
    'todayApprovals', coalesce((select jsonb_agg(hris.clock_approval_json(c)) from public.clock_approval_requests c
                                 where c.employee_id = v_emp and c.date = v_today and c.status = 'pending'), '[]'::jsonb),
    'myReligion', v_religion
  );
end;
$$;

-- A1: the employee explains a late clock-in of their own (within 7 days), or HR records it.
create or replace function hris.attendance_set_late_reason(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_reason text := left(btrim(coalesce(p ->> 'reason', '')), 500);
  v_emp uuid := coalesce(nullif(p ->> 'employeeId', '')::uuid, public.my_employee_id());
  v_date date := coalesce(nullif(p ->> 'date', '')::date, hris.wita(now())::date);
begin
  if v_reason = '' then return jsonb_build_object('_status', 400, 'error', 'reason_required'); end if;
  if v_emp is distinct from public.my_employee_id() and not public.is_hr() then
    return jsonb_build_object('_status', 403, 'error', 'forbidden');
  end if;
  if not public.is_hr() and v_date < hris.wita(now())::date - 7 then
    return jsonb_build_object('_status', 400, 'error', 'too_late');
  end if;
  perform set_config('hris.reason', 'Alasan telat', true);
  update public.attendance set late_reason = v_reason
   where employee_id = v_emp and date = v_date and late_minutes > 0;
  if not found then return jsonb_build_object('_status', 404, 'error', 'not_found'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- A3: the trail of one attendance day (owner or HR, by RLS on attendance_revisions).
create or replace function hris.attendance_history(p jsonb) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', r.id, 'op', r.op, 'kind', r.kind, 'old', r.old_row, 'new', r.new_row,
      'by', r.changed_by_name, 'reason', r.reason, 'at', r.changed_at) order by r.changed_at), '[]'::jsonb)
    from public.attendance_revisions r
   where r.employee_id = (p ->> 'employeeId')::uuid and r.date = (p ->> 'date')::date;
$$;

revoke all on all functions in schema hris from public, anon;
grant execute on all functions in schema hris to authenticated;
