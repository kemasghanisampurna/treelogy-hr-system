-- =============================================================================
-- 0101 · Lembur, jadwal & shift, hari libur for the Rust API
-- -----------------------------------------------------------------------------
-- The Rust API serves these Next.js route handlers at the same addresses, with
-- the same bodies, status codes and error codes, so the copied components
-- (overtime-view, shifts-view, holidays-view) work unchanged:
--
--   POST/PUT/PATCH /api/overtime        overtime_create / overtime_revise / overtime_decide
--   GET            /api/overtime/proof  (storage only, no function)
--   POST/PATCH/DELETE /api/shifts       shift_create / shift_update / shift_delete
--   POST           /api/shifts/assignments  shift_assign
--   POST/PATCH/DELETE /api/schedule/templates  schedule_template_create / _update / _delete
--   PATCH          /api/schedule/employee     schedule_employee_set
--   POST           /api/employees/hours       employee_hours_set
--   POST/DELETE    /api/holidays              holiday_create / holiday_delete
--
-- Page data: overtime_page, schedule_page, holidays_page.
--
-- Everything is SECURITY INVOKER: the Next.js routes use the user's own client,
-- so the same RLS policies decide. The one exception is
-- overtime_notify_approvers (SECURITY DEFINER): notifyApprovers() of the web app
-- reads public.approver_employees() with the service role, and that function is
-- not executable by `authenticated`.
--
-- A reply may carry `_status`; the API turns it into the HTTP status.
-- Purely additive: only functions in the private `hris` schema.
-- =============================================================================

-- ---- helpers ----------------------------------------------------------------

-- A text as uuid, or null when it is not one (PostgREST answered such ids with an error).
create or replace function hris.schedule_uuid(t text) returns uuid
language plpgsql immutable set search_path = '' as $$
begin
  return t::uuid;
exception when others then
  return null;
end;
$$;

-- "HH:MM", 00:00–23:59: the HHMM regex of the Next.js routes.
create or replace function hris.schedule_hhmm_ok(t text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(t ~ '^([01][0-9]|2[0-3]):([0-5][0-9])$', false)
$$;

-- cleanDays() of the schedule routes: unique whole days 0..6, sorted; null when none.
-- Elements are read as JavaScript's Number() would (null → 0, "3" → 3, true → 1).
create or replace function hris.schedule_clean_days(p jsonb) returns int[]
language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(p) = 'array' then (
    select array_agg(distinct v::int order by v::int)
      from (
        select case jsonb_typeof(x)
                 when 'number' then (x #>> '{}')::numeric
                 when 'null' then 0
                 when 'boolean' then case when (x #>> '{}')::boolean then 1 else 0 end
                 when 'string' then case
                   when btrim(x #>> '{}') = '' then 0
                   when btrim(x #>> '{}') ~ '^[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?$'
                     then btrim(x #>> '{}')::numeric
                 end
               end as v
          from jsonb_array_elements(p) as x
      ) s
     where v is not null and v = trunc(v) and v between 0 and 6)
  end
$$;

-- mapOvertime() of the web app.
create or replace function hris.overtime_json(o public.overtime_requests) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', o.id, 'employeeId', o.employee_id, 'date', o.date,
    'startTime', left(o.start_time::text, 5), 'endTime', left(o.end_time::text, 5),
    'hours', coalesce(o.hours, 0), 'reason', coalesce(o.reason, ''),
    'ratePerHour', coalesce(o.rate_per_hour, 0), 'amount', coalesce(o.amount, 0),
    'contractType', coalesce(o.contract_type, 'pkwt'), 'status', o.status, 'approver', o.approver,
    'rejectionReason', o.rejection_reason,
    'managerApprover', o.manager_approver, 'managerApprovedAt', o.manager_approved_at,
    'hrApprover', o.hr_approver, 'hrApprovedAt', o.hr_approved_at,
    'proofPath', o.proof_path, 'requestedAt', o.requested_at, 'revisionNote', o.revision_note
  );
$$;

-- mapShift() of the web app.
create or replace function hris.shift_json(s public.shifts) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', s.id, 'name', s.name, 'team', s.team,
    'startTime', left(s.start_time::text, 5), 'endTime', left(s.end_time::text, 5),
    'breakMinutes', coalesce(s.break_minutes, 0), 'overtimeAfter', left(s.overtime_after::text, 5),
    'color', coalesce(s.color, '#3d5a2e')
  );
$$;

-- mapScheduleTemplate() of the web app.
create or replace function hris.schedule_template_json(t public.schedule_templates) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', t.id, 'name', t.name,
    'workDays', to_jsonb(coalesce(t.work_days, array[1,2,3,4,5])),
    'workStart', coalesce(left(t.work_start::text, 5), ''), 'workEnd', coalesce(left(t.work_end::text, 5), '')
  );
$$;

-- mapHoliday() of the web app.
create or replace function hris.holiday_json(h public.holidays) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', h.id, 'date', h.date, 'name', h.name, 'type', h.type, 'religion', h.religion);
$$;

-- contractRatePerHour(): part-timers carry their own hourly wage; monthly staff base salary / 160.
create or replace function hris.overtime_rate(p_type text, p_base numeric, p_hourly numeric) returns numeric
language sql immutable set search_path = '' as $$
  select case when p_type = 'parttime' then round(coalesce(p_hourly, 0)) else round(coalesce(p_base, 0) / 160.0) end
$$;

-- overtimePayEstimate(): PKWTT pays 1.5× the first hour and 2× the rest; PKWT and part-time 1×.
create or replace function hris.overtime_pay(p_rate numeric, p_hours numeric, p_type text) returns numeric
language sql immutable set search_path = '' as $$
  select round(case when p_type = 'pkwtt'
                    then p_rate * 1.5 * least(greatest(p_hours, 0), 1) + p_rate * 2 * greatest(p_hours - 1, 0)
                    else p_rate * greatest(p_hours, 0) end)
$$;

-- isValidUploadedPath(path, employeeId, PROOF_EXTS): exactly `<employeeId>/<uuid>.<ext>`.
create or replace function hris.overtime_proof_ok(p_path text, p_employee text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(
    array_length(string_to_array(p_path, '/'), 1) = 2
    and split_part(p_path, '/', 1) = p_employee
    and split_part(p_path, '/', 2) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|jpeg|png|webp|heic|pdf)$',
    false)
$$;

-- notifyApprovers() of the web app: HR/admin and the requester's direct atasan, overtime bell.
create or replace function hris.overtime_notify_approvers(p_requester uuid, p_title text, p_body text)
returns void language sql security definer set search_path = '' as $$
  select hris.notify(array(select a.employee_id from public.approver_employees(p_requester) a),
                     'overtime', 'pending', p_title, p_body, '/overtime');
$$;

-- ---- POST /api/overtime -------------------------------------------------------

create or replace function hris.overtime_create(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_emp_text text := coalesce(p ->> 'employeeId', '');
  v_date text := coalesce(p ->> 'date', '');
  v_start text := coalesce(p ->> 'startTime', '');
  v_end text := coalesce(p ->> 'endTime', '');
  v_proof_path text := nullif(p ->> 'proofPath', '');
  v_mins int;
  v_hours numeric;
  v_type text;
  v_rate numeric;
  e record;
  r public.overtime_requests;
begin
  if v_emp_text = '' then return jsonb_build_object('_status', 400, 'error', 'employee_required'); end if;
  if v_date !~ '^\d{4}-\d{2}-\d{2}$' then return jsonb_build_object('_status', 400, 'error', 'invalid_date'); end if;
  if not hris.schedule_hhmm_ok(v_start) or not hris.schedule_hhmm_ok(v_end) then
    return jsonb_build_object('_status', 400, 'error', 'invalid_time');
  end if;
  v_mins := hris.clock_minutes(v_end) - hris.clock_minutes(v_start);
  if v_mins <= 0 then return jsonb_build_object('_status', 400, 'error', 'end_before_start'); end if;
  v_hours := round(v_mins / 60.0, 2);

  -- Snapshot the rate and contract type from the employee (an unknown employee: 0, PKWT).
  select base_salary, hourly_rate, name, team, contract_type into e
    from public.employees where id = hris.schedule_uuid(v_emp_text);
  v_type := case when e.contract_type in ('pkwtt', 'parttime') then e.contract_type else 'pkwt' end;
  v_rate := hris.overtime_rate(v_type, e.base_salary, e.hourly_rate);

  -- The proof was uploaded by the browser (or by the API from `proofFile`); only its path arrives here.
  if v_proof_path is not null and not hris.overtime_proof_ok(v_proof_path, v_emp_text) then
    return jsonb_build_object('_status', 400, 'error', 'invalid_path');
  end if;

  begin
    insert into public.overtime_requests (employee_id, date, start_time, end_time, hours, reason, rate_per_hour,
                                          amount, contract_type, status, proof_path)
    values (v_emp_text::uuid, v_date::date, v_start::time, v_end::time, v_hours,
            nullif(btrim(coalesce(p ->> 'reason', '')), ''), v_rate, hris.overtime_pay(v_rate, v_hours, v_type),
            v_type, 'pending', v_proof_path)
    returning * into r;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;

  if e.team is not null then
    perform hris.overtime_notify_approvers(r.employee_id,
      coalesce(e.name, 'Karyawan') || ' mengajukan lembur',
      hris.fmt_date(r.date) || ' · ' || trim_scale(v_hours)::text || ' jam · perlu persetujuan Anda');
  end if;
  return jsonb_build_object('ok', true, 'request', hris.overtime_json(r));
end;
$$;

-- ---- PUT /api/overtime: the requester fixes the request and sends it again ----

create or replace function hris.overtime_revise(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_id uuid := hris.schedule_uuid(p ->> 'id');
  v_date text := coalesce(p ->> 'date', '');
  v_start text := coalesce(p ->> 'startTime', '');
  v_end text := coalesce(p ->> 'endTime', '');
  v_proof_path text := nullif(p ->> 'proofPath', '');
  v_me uuid := public.my_employee_id();
  v_mins int;
  v_hours numeric;
  v_type text;
  v_rate numeric;
  prev public.overtime_requests;
  e record;
  r public.overtime_requests;
begin
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'id_required'); end if;
  if v_date !~ '^\d{4}-\d{2}-\d{2}$' then return jsonb_build_object('_status', 400, 'error', 'invalid_date'); end if;
  if not hris.schedule_hhmm_ok(v_start) or not hris.schedule_hhmm_ok(v_end) then
    return jsonb_build_object('_status', 400, 'error', 'invalid_time');
  end if;
  v_mins := hris.clock_minutes(v_end) - hris.clock_minutes(v_start);
  if v_mins <= 0 then return jsonb_build_object('_status', 400, 'error', 'end_before_start'); end if;
  v_hours := round(v_mins / 60.0, 2);

  select * into prev from public.overtime_requests where id = v_id;
  if not found then return jsonb_build_object('_status', 404, 'error', 'not_found'); end if;
  -- revisionGuard(): only the owner, and only while pending or rejected.
  if v_me is null or prev.employee_id <> v_me then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;
  if prev.status not in ('pending', 'rejected') then
    return jsonb_build_object('_status', 400, 'error', 'already_decided');
  end if;

  select base_salary, hourly_rate, contract_type into e from public.employees where id = prev.employee_id;
  v_type := case when e.contract_type in ('pkwtt', 'parttime') then e.contract_type else 'pkwt' end;
  v_rate := hris.overtime_rate(v_type, e.base_salary, e.hourly_rate);

  -- A new proof replaces the old one; without one the old one stays.
  if v_proof_path is not null and not hris.overtime_proof_ok(v_proof_path, prev.employee_id::text) then
    return jsonb_build_object('_status', 400, 'error', 'invalid_path');
  end if;

  begin
    update public.overtime_requests set
      date = v_date::date, start_time = v_start::time, end_time = v_end::time, hours = v_hours,
      reason = nullif(btrim(coalesce(p ->> 'reason', '')), ''), rate_per_hour = v_rate,
      amount = hris.overtime_pay(v_rate, v_hours, v_type), contract_type = v_type,
      proof_path = coalesce(v_proof_path, prev.proof_path),
      -- revisionReset(): back to the approvers from scratch.
      status = 'pending', approver = null, rejection_reason = null,
      manager_approver = null, manager_approved_at = null, hr_approver = null, hr_approved_at = null,
      revision_note = nullif(btrim(coalesce(prev.rejection_reason, '')), '')
    where id = prev.id
    returning * into r;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  if r.id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;

  perform hris.overtime_notify_approvers(prev.employee_id,
    hris.my_name() || ' memperbaiki pengajuan lembur',
    hris.fmt_date(r.date) || ' · ' || trim_scale(v_hours)::text || ' jam · perlu ditinjau ulang');
  return jsonb_build_object('ok', true, 'request', hris.overtime_json(r));
end;
$$;

-- ---- PATCH /api/overtime: atasan first, then HR (applyApproval of the web app) ----

create or replace function hris.overtime_decide(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_action text := coalesce(p ->> 'action', '');
  v_reason text := btrim(coalesce(p ->> 'reason', ''));
  v_name text := hris.my_name();
  v_me uuid := public.my_employee_id();
  v_hr boolean := public.has_perm('employees.manage');
  v_mgr boolean;
  v_need_mgr boolean;
  v_status text;
  v_meta text;
  v_team text;
  prev public.overtime_requests;
  r public.overtime_requests;
begin
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'id_required'); end if;
  if v_action not in ('approve', 'reject', 'reset') then
    return jsonb_build_object('_status', 400, 'error', 'invalid_input');
  end if;
  -- B1: a rejection always carries its reason.
  if v_action = 'reject' and v_reason = '' then
    return jsonb_build_object('_status', 400, 'error', 'reason_required');
  end if;

  select * into prev from public.overtime_requests where id = hris.schedule_uuid(p ->> 'id');
  if not found then return jsonb_build_object('_status', 404, 'error', 'not_found'); end if;
  select team::text into v_team from public.employees where id = prev.employee_id;

  -- Checked for HR too: an HR who is also the direct atasan approves both steps at once.
  v_mgr := public.is_manager_of(prev.employee_id);
  if v_action = 'reset' and not v_hr then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;
  if v_action <> 'reset' and not v_hr and not v_mgr then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;
  v_need_mgr := public.employee_requires_manager(prev.employee_id);

  -- Deciding one's own request: only HR with nobody above them (canDecideOwnRequest).
  if v_me is not null and prev.employee_id = v_me and v_action <> 'reset' and not (v_hr and not v_need_mgr) then
    return jsonb_build_object('_status', 403, 'error', 'self_approval');
  end if;

  if v_action = 'reset' then
    v_status := 'pending';
    update public.overtime_requests set status = 'pending', approver = null, rejection_reason = null,
      manager_approver = null, manager_approved_at = null, hr_approver = null, hr_approved_at = null
    where id = prev.id returning * into r;
  elsif prev.status <> 'pending' then
    return jsonb_build_object('_status', 400, 'error', 'already_decided');
  elsif v_action = 'reject' then
    v_status := 'rejected';
    update public.overtime_requests set status = 'rejected', approver = v_name, rejection_reason = v_reason
    where id = prev.id returning * into r;
  elsif not v_hr then
    -- Manager step: never final on its own.
    if prev.manager_approver is not null then
      return jsonb_build_object('_status', 400, 'error', 'already_decided');
    end if;
    v_status := 'pending';
    update public.overtime_requests set manager_approver = v_name, manager_approved_at = now()
    where id = prev.id returning * into r;
  elsif v_need_mgr and prev.manager_approver is null then
    if not v_mgr then return jsonb_build_object('_status', 400, 'error', 'awaiting_manager'); end if;
    v_status := 'approved';
    update public.overtime_requests set manager_approver = v_name, manager_approved_at = now(),
      hr_approver = v_name, hr_approved_at = now(), status = 'approved', approver = v_name
    where id = prev.id returning * into r;
  else
    v_status := 'approved';
    update public.overtime_requests set hr_approver = v_name, hr_approved_at = now(), status = 'approved',
      approver = v_name
    where id = prev.id returning * into r;
  end if;
  if r.id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;

  v_meta := hris.fmt_date(r.date) || ' · ' || trim_scale(r.hours)::text || ' jam';
  if v_status in ('approved', 'rejected') then
    perform hris.notify(array[r.employee_id], 'overtime', v_status,
      'Lembur ' || case when v_status = 'approved' then 'disetujui' else 'ditolak' end,
      v_meta
        || case when r.approver is not null and r.approver <> '' then ' · oleh ' || r.approver else '' end
        || case when v_status = 'rejected' and coalesce(r.rejection_reason, '') <> ''
                then ' · "' || r.rejection_reason || '"' else '' end
        || case when v_status = 'rejected' then ' · Buka untuk perbaiki & kirim ulang' else '' end,
      '/overtime');
  elsif v_action = 'approve' and not v_hr then
    perform hris.notify(array[r.employee_id], 'overtime', 'pending', 'Lembur disetujui atasan',
      v_meta || ' · oleh ' || v_name || ' — menunggu HR', '/overtime');
    if v_team is not null then
      perform hris.overtime_notify_approvers(r.employee_id, 'Lembur menunggu persetujuan HR',
        v_meta || ' · sudah disetujui atasan');
    end if;
  end if;
  return jsonb_build_object('ok', true, 'request', hris.overtime_json(r));
end;
$$;

-- ---- Page data: /overtime ---------------------------------------------------------

create or replace function hris.overtime_page() returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_emp uuid := public.my_employee_id();
  e record;
  v_found boolean;
  v_type text;
begin
  select base_salary, hourly_rate, contract_type into e from public.employees where id = v_emp;
  v_found := found;
  v_type := case when e.contract_type in ('pkwtt', 'parttime') then e.contract_type else 'pkwt' end;
  return jsonb_build_object(
    -- RLS: HR sees everyone, an atasan their team, others themselves.
    'requests', coalesce((select jsonb_agg(hris.overtime_json(o) order by o.requested_at desc, o.id)
                            from public.overtime_requests o), '[]'::jsonb),
    -- Inactive employees too, so old requests keep their name.
    'employees', coalesce((select jsonb_agg(jsonb_build_object(
        'id', x.id, 'name', x.name, 'team', x.team, 'position', coalesce(x.position, ''),
        'managerId', x.manager_id, 'status', x.status) order by x.id)
        from public.employees x), '[]'::jsonb),
    'selfRatePerHour', case when v_found
                            then hris.overtime_rate(v_type, e.base_salary, e.hourly_rate) else 0 end,
    'selfContractType', v_type,
    'selfRequiresManager', case when v_emp is null then true else public.employee_requires_manager(v_emp) end
  );
end;
$$;

-- ---- /api/shifts (HR or shifts.manage, by RLS) -------------------------------------

-- validate() of the shifts route; `partial` checks only the keys present.
create or replace function hris.shift_invalid(p jsonb, p_partial boolean) returns text
language plpgsql immutable set search_path = '' as $$
declare k text;
begin
  if not p_partial or p ? 'name' then
    if btrim(coalesce(p ->> 'name', '')) = '' then return 'name_required'; end if;
  end if;
  if not p_partial or p ? 'team' then
    if coalesce(p ->> 'team', '') not in ('factory', 'farm', 'office') then return 'invalid_team'; end if;
  end if;
  foreach k in array array['startTime', 'endTime', 'overtimeAfter'] loop
    if not p_partial or p ? k then
      if not hris.schedule_hhmm_ok(p ->> k) then return 'invalid_time'; end if;
    end if;
  end loop;
  if coalesce(p ->> 'color', '') <> '' and p ->> 'color' !~ '^#[0-9a-fA-F]{6}$' then return 'invalid_color'; end if;
  return null;
end;
$$;

-- Math.max(0, Math.floor(Number(breakMinutes) || 0)).
create or replace function hris.shift_break(p jsonb) returns int
language plpgsql immutable set search_path = '' as $$
begin
  return greatest(0, floor(coalesce(nullif(btrim(coalesce(p ->> 'breakMinutes', '')), '')::numeric, 0)))::int;
exception when others then
  return 0;
end;
$$;

create or replace function hris.shift_create(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_invalid text := hris.shift_invalid(p, false);
  s public.shifts;
begin
  if v_invalid is not null then return jsonb_build_object('_status', 400, 'error', v_invalid); end if;
  begin
    insert into public.shifts (name, team, start_time, end_time, break_minutes, overtime_after, color)
    values (btrim(p ->> 'name'), (p ->> 'team')::public.team_t, (p ->> 'startTime')::time, (p ->> 'endTime')::time,
            case when p ? 'breakMinutes' then hris.shift_break(p) else 60 end, (p ->> 'overtimeAfter')::time,
            coalesce(nullif(p ->> 'color', ''), '#3d5a2e'))
    returning * into s;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  return jsonb_build_object('ok', true, 'shift', hris.shift_json(s));
end;
$$;

create or replace function hris.shift_update(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_invalid text;
  s public.shifts;
begin
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'id_required'); end if;
  v_invalid := hris.shift_invalid(p, true);
  if v_invalid is not null then return jsonb_build_object('_status', 400, 'error', v_invalid); end if;
  if not (p ?| array['name', 'team', 'startTime', 'endTime', 'breakMinutes', 'overtimeAfter', 'color']) then
    return jsonb_build_object('_status', 400, 'error', 'nothing_to_update');
  end if;
  begin
    update public.shifts set
      name = case when p ? 'name' then btrim(p ->> 'name') else name end,
      team = case when p ? 'team' then (p ->> 'team')::public.team_t else team end,
      start_time = case when p ? 'startTime' then (p ->> 'startTime')::time else start_time end,
      end_time = case when p ? 'endTime' then (p ->> 'endTime')::time else end_time end,
      break_minutes = case when p ? 'breakMinutes' then hris.shift_break(p) else break_minutes end,
      overtime_after = case when p ? 'overtimeAfter' then (p ->> 'overtimeAfter')::time else overtime_after end,
      color = case when p ? 'color' then coalesce(nullif(p ->> 'color', ''), '#3d5a2e') else color end
    where id = (p ->> 'id')::uuid
    returning * into s;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  if s.id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;
  return jsonb_build_object('ok', true, 'shift', hris.shift_json(s));
end;
$$;

-- Assignments cascade in the schema.
create or replace function hris.shift_delete(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare v_id uuid;
begin
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'id_required'); end if;
  begin
    delete from public.shifts where id = (p ->> 'id')::uuid returning id into v_id;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  if v_id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- POST /api/shifts/assignments: sets (or, without shiftId, clears) one employee's shift for one date.
create or replace function hris.shift_assign(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare a public.shift_assignments;
begin
  if coalesce(p ->> 'employeeId', '') = '' then
    return jsonb_build_object('_status', 400, 'error', 'employee_required');
  end if;
  if coalesce(p ->> 'date', '') !~ '^\d{4}-\d{2}-\d{2}$' then
    return jsonb_build_object('_status', 400, 'error', 'invalid_date');
  end if;
  begin
    if coalesce(p ->> 'shiftId', '') = '' then
      delete from public.shift_assignments
       where employee_id = (p ->> 'employeeId')::uuid and date = (p ->> 'date')::date;
      return jsonb_build_object('ok', true, 'assignment', null);
    end if;
    insert into public.shift_assignments (employee_id, shift_id, date)
    values ((p ->> 'employeeId')::uuid, (p ->> 'shiftId')::uuid, (p ->> 'date')::date)
    on conflict (employee_id, date) do update set shift_id = excluded.shift_id
    returning * into a;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  return jsonb_build_object('ok', true, 'assignment', jsonb_build_object(
    'id', a.id, 'employeeId', a.employee_id, 'shiftId', a.shift_id, 'date', a.date));
end;
$$;

-- ---- /api/schedule/templates (HR or shifts.manage, by RLS) ---------------------------

create or replace function hris.schedule_template_invalid(p jsonb, p_partial boolean) returns text
language plpgsql immutable set search_path = '' as $$
declare k text;
begin
  if not p_partial or p ? 'name' then
    if btrim(coalesce(p ->> 'name', '')) = '' then return 'name_required'; end if;
  end if;
  if not p_partial or p ? 'workDays' then
    if hris.schedule_clean_days(p -> 'workDays') is null then return 'invalid_days'; end if;
  end if;
  foreach k in array array['workStart', 'workEnd'] loop
    if not p_partial or p ? k then
      if not hris.schedule_hhmm_ok(p ->> k) then return 'invalid_time'; end if;
    end if;
  end loop;
  return null;
end;
$$;

create or replace function hris.schedule_template_create(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_invalid text := hris.schedule_template_invalid(p, false);
  t public.schedule_templates;
begin
  if v_invalid is not null then return jsonb_build_object('_status', 400, 'error', v_invalid); end if;
  begin
    insert into public.schedule_templates (name, work_days, work_start, work_end)
    values (btrim(p ->> 'name'), hris.schedule_clean_days(p -> 'workDays'), (p ->> 'workStart')::time,
            (p ->> 'workEnd')::time)
    returning * into t;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  return jsonb_build_object('ok', true, 'template', hris.schedule_template_json(t));
end;
$$;

create or replace function hris.schedule_template_update(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_invalid text;
  t public.schedule_templates;
begin
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'id_required'); end if;
  v_invalid := hris.schedule_template_invalid(p, true);
  if v_invalid is not null then return jsonb_build_object('_status', 400, 'error', v_invalid); end if;
  if not (p ?| array['name', 'workDays', 'workStart', 'workEnd']) then
    return jsonb_build_object('_status', 400, 'error', 'nothing_to_update');
  end if;
  begin
    update public.schedule_templates set
      name = case when p ? 'name' then btrim(p ->> 'name') else name end,
      work_days = case when p ? 'workDays' then hris.schedule_clean_days(p -> 'workDays') else work_days end,
      work_start = case when p ? 'workStart' then (p ->> 'workStart')::time else work_start end,
      work_end = case when p ? 'workEnd' then (p ->> 'workEnd')::time else work_end end
    where id = (p ->> 'id')::uuid
    returning * into t;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  if t.id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;
  return jsonb_build_object('ok', true, 'template', hris.schedule_template_json(t));
end;
$$;

create or replace function hris.schedule_template_delete(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare v_id uuid;
begin
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'id_required'); end if;
  begin
    delete from public.schedule_templates where id = (p ->> 'id')::uuid returning id into v_id;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  if v_id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---- PATCH /api/schedule/employee (employees: HR only, by RLS) -----------------------
-- Mode 1: { templateId, employeeIds[] } applies a template to many employees.
-- Mode 2: { employeeId, workDays, workStart, workEnd } sets one custom schedule.
-- As in the Next.js route, rows RLS filters out are not an error.

create or replace function hris.schedule_employee_set(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_days int[];
  t public.schedule_templates;
  v_ids uuid[];
begin
  if coalesce(p ->> 'templateId', '') <> '' and jsonb_typeof(p -> 'employeeIds') = 'array'
     and jsonb_array_length(p -> 'employeeIds') > 0 then
    select * into t from public.schedule_templates where id = hris.schedule_uuid(p ->> 'templateId');
    if not found then return jsonb_build_object('_status', 404, 'error', 'template_not_found'); end if;
    begin
      v_ids := array(select x::uuid from jsonb_array_elements_text(p -> 'employeeIds') as x);
      update public.employees set work_days = t.work_days, work_start = t.work_start, work_end = t.work_end,
             schedule_template_id = t.id, schedule_set = true
       where id = any(v_ids);
    exception when others then
      return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
    end;
    return jsonb_build_object('ok', true, 'applied', jsonb_array_length(p -> 'employeeIds'));
  end if;

  if coalesce(p ->> 'employeeId', '') = '' then
    return jsonb_build_object('_status', 400, 'error', 'employee_required');
  end if;
  v_days := hris.schedule_clean_days(p -> 'workDays');
  if v_days is null then return jsonb_build_object('_status', 400, 'error', 'invalid_days'); end if;
  if not hris.schedule_hhmm_ok(p ->> 'workStart') or not hris.schedule_hhmm_ok(p ->> 'workEnd') then
    return jsonb_build_object('_status', 400, 'error', 'invalid_time');
  end if;
  begin
    update public.employees set work_days = v_days, work_start = (p ->> 'workStart')::time,
           work_end = (p ->> 'workEnd')::time, schedule_template_id = null, schedule_set = true
     where id = (p ->> 'employeeId')::uuid;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---- POST /api/employees/hours (employees: HR only, by RLS) ----------------------------

create or replace function hris.employee_hours_set(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare v_id uuid;
begin
  if coalesce(p ->> 'id', '') = '' or not hris.schedule_hhmm_ok(p ->> 'workStart')
     or not hris.schedule_hhmm_ok(p ->> 'workEnd') then
    return jsonb_build_object('_status', 400, 'error', 'invalid_input');
  end if;
  begin
    update public.employees set work_start = (p ->> 'workStart')::time, work_end = (p ->> 'workEnd')::time
     where id = (p ->> 'id')::uuid
    returning id into v_id;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  -- RLS silently filters a non-HR write to zero rows: that is a refusal.
  if v_id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;
  return jsonb_build_object('ok', true, 'id', p ->> 'id', 'workStart', p ->> 'workStart', 'workEnd', p ->> 'workEnd');
end;
$$;

-- ---- Page data: /shifts -------------------------------------------------------------

create or replace function hris.schedule_page() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'templates', coalesce((select jsonb_agg(hris.schedule_template_json(t) order by t.id)
                             from public.schedule_templates t), '[]'::jsonb),
    'employees', coalesce((select jsonb_agg(jsonb_build_object(
        'id', e.id, 'name', e.name, 'team', e.team, 'position', coalesce(e.position, ''),
        'workDays', to_jsonb(coalesce(e.work_days, array[1,2,3,4,5])),
        'workStart', coalesce(left(e.work_start::text, 5), '08:00'),
        'workEnd', coalesce(left(e.work_end::text, 5), '17:00'),
        'scheduleTemplateId', e.schedule_template_id,
        -- Rows from before the column existed count as set.
        'scheduleSet', coalesce(e.schedule_set, true)) order by e.id)
        from public.employees e where e.status = 'active'), '[]'::jsonb)
  );
$$;

-- ---- /api/holidays (HR or shifts.manage, by RLS) ---------------------------------------

create or replace function hris.holiday_create(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_type text := coalesce(p ->> 'type', '');
  v_religion text := case when v_type = 'religious' then p ->> 'religion' end;
  h public.holidays;
begin
  if coalesce(p ->> 'date', '') !~ '^\d{4}-\d{2}-\d{2}$' then
    return jsonb_build_object('_status', 400, 'error', 'invalid_date');
  end if;
  if btrim(coalesce(p ->> 'name', '')) = '' then return jsonb_build_object('_status', 400, 'error', 'name_required'); end if;
  if v_type not in ('public', 'religious') then return jsonb_build_object('_status', 400, 'error', 'invalid_type'); end if;
  if v_type = 'religious' and coalesce(v_religion, '') not in ('islam', 'kristen', 'katolik', 'hindu', 'buddha', 'konghucu') then
    return jsonb_build_object('_status', 400, 'error', 'religion_required');
  end if;
  begin
    insert into public.holidays (date, name, type, religion)
    values ((p ->> 'date')::date, btrim(p ->> 'name'), v_type, v_religion::public.religion_t)
    returning * into h;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  return jsonb_build_object('ok', true, 'holiday', hris.holiday_json(h));
end;
$$;

create or replace function hris.holiday_delete(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare v_id uuid;
begin
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'id_required'); end if;
  begin
    delete from public.holidays where id = (p ->> 'id')::uuid returning id into v_id;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  if v_id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function hris.holidays_page() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'holidays', coalesce((select jsonb_agg(hris.holiday_json(h) order by h.date, h.id) from public.holidays h), '[]'::jsonb)
  );
$$;

-- ---- grants (this module's functions only) ----------------------------------------------

do $$
declare f regprocedure;
begin
  for f in
    select p.oid::regprocedure from pg_proc p
     where p.pronamespace = 'hris'::regnamespace
       and p.proname in ('schedule_uuid', 'schedule_hhmm_ok', 'schedule_clean_days', 'overtime_json', 'shift_json',
                         'schedule_template_json', 'holiday_json', 'overtime_rate', 'overtime_pay', 'overtime_proof_ok',
                         'overtime_notify_approvers', 'overtime_create', 'overtime_revise', 'overtime_decide',
                         'overtime_page', 'shift_invalid', 'shift_break', 'shift_create', 'shift_update', 'shift_delete',
                         'shift_assign', 'schedule_template_invalid', 'schedule_template_create',
                         'schedule_template_update', 'schedule_template_delete', 'schedule_employee_set',
                         'employee_hours_set', 'schedule_page', 'holiday_create', 'holiday_delete', 'holidays_page')
  loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
