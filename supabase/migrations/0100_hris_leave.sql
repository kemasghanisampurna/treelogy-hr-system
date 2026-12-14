-- =============================================================================
-- 0100 · Cuti & izin and tabungan libur for the Rust API
-- -----------------------------------------------------------------------------
-- The Rust API serves /api/leave (POST/PUT/PATCH), /api/leave/proof and
-- /api/tabungan (POST/PATCH) at the same addresses and with the same answers
-- as the Next.js route handlers, so the leave components are used unchanged.
-- Each route is one function here; a reply may carry `_status`, which the API
-- turns into the HTTP status and strips.
--
-- Functions only: no table, policy or data change.
--
-- Runs as the caller (RLS decides who sees and changes which rows), except the
-- few helpers that stand in for the Next.js service-role client:
--   * hris.leave_notify_approvers  notifyApprovers() (approver_employees is not granted to users)
--   * hris.leave_apply_usage       adjustLeaveUsage()  (balance writes are HR-only by RLS)
--   * hris.tabungan_balance        readTabunganBalance()
--   * hris.tabungan_apply          adjustTabungan()    (a manager may approve a tabungan entry)
-- Each repeats the permission check of the Next.js route that called it.
--
-- B1 (a rejection needs a reason) is kept exactly as in the Next.js app.
-- =============================================================================

-- ---- JSON shapes (mapLeave / mapTabungan of src/lib/data.ts) -----------------

create or replace function hris.leave_json(r public.leave_requests) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', r.id, 'employeeId', r.employee_id, 'type', r.type, 'startDate', r.start_date, 'endDate', r.end_date,
    'days', coalesce(r.days, 0), 'reason', coalesce(r.reason, ''), 'status', r.status, 'approver', r.approver,
    'rejectionReason', r.rejection_reason, 'managerApprover', r.manager_approver,
    'managerApprovedAt', r.manager_approved_at, 'hrApprover', r.hr_approver, 'hrApprovedAt', r.hr_approved_at,
    'requestedAt', r.requested_at, 'proofPath', r.proof_path, 'revisionNote', r.revision_note
  );
$$;

create or replace function hris.tabungan_json(t public.tabungan_libur_entries) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', t.id, 'employeeId', t.employee_id, 'kind', t.kind, 'days', coalesce(t.days, 0),
    'eventDate', t.event_date, 'reason', coalesce(t.reason, ''), 'source', coalesce(t.source, 'manual'),
    'sourceId', t.source_id, 'status', t.status, 'approver', t.approver, 'rejectionReason', t.rejection_reason,
    'proofPath', t.proof_path, 'requestedAt', t.requested_at, 'decidedAt', t.decided_at
  );
$$;

-- ---- small helpers -----------------------------------------------------------

-- JavaScript truthiness of a JSON value (`if (body.x)`).
create or replace function hris.leave_truthy(v jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select case jsonb_typeof(v)
           when 'string' then v #>> '{}' <> ''
           when 'number' then (v #>> '{}')::numeric <> 0
           when 'boolean' then (v #>> '{}')::boolean
           when 'object' then true
           when 'array' then true
           else false
         end;
$$;

-- `s?.trim() || null`: surrounding whitespace removed, empty becomes null.
create or replace function hris.leave_trim(s text) returns text
language sql immutable set search_path = '' as $$
  select nullif(regexp_replace(coalesce(s, ''), '^[[:space:]]+|[[:space:]]+$', '', 'g'), '');
$$;

-- isValidUploadedPath() of src/lib/storage-path.ts: exactly "<employeeId>/<uuid>.<ext>".
create or replace function hris.leave_valid_proof_path(p_path jsonb, p_employee text) returns boolean
language sql immutable set search_path = '' as $$
  select jsonb_typeof(p_path) = 'string'
     and coalesce(array_length(string_to_array(p_path #>> '{}', '/'), 1), 0) = 2
     and split_part(p_path #>> '{}', '/', 1) = p_employee
     and split_part(p_path #>> '{}', '/', 2)
         ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[^.]*$'
     and lower(substring(split_part(p_path #>> '{}', '/', 2) from '\.([^.]*)$'))
         in ('jpg', 'jpeg', 'png', 'webp', 'heic', 'pdf');
$$;

-- LEAVE_LABEL of the route handler (notifications).
create or replace function hris.leave_label(p_type text) returns text
language sql immutable set search_path = '' as $$
  select case p_type
           when 'annual' then 'Cuti tahunan'
           when 'sick' then 'Sakit'
           when 'unpaid' then 'Cuti tanpa gaji'
           when 'tukar-libur' then 'Tukar libur'
           when 'company' then 'Cuti perusahaan'
           else p_type
         end;
$$;

-- `Math.max(1, Math.floor(Number(body.days) || 1))`.
create or replace function hris.tabungan_days(v jsonb) returns numeric
language plpgsql immutable set search_path = '' as $$
declare
  n numeric;
begin
  begin
    n := case jsonb_typeof(v)
           when 'number' then (v #>> '{}')::numeric
           when 'string' then case when btrim(v #>> '{}') = '' then 0 else btrim(v #>> '{}')::numeric end
           when 'boolean' then case when (v #>> '{}')::boolean then 1 else 0 end
           when 'null' then 0
         end;
  exception when others then
    n := null;
  end;
  if n is null or n = 0 then n := 1; end if;
  return greatest(1, floor(n));
end;
$$;

-- ---- service-role stand-ins (SECURITY DEFINER) -------------------------------

-- notifyApprovers(): HR/admin + the requester's direct atasan, tone "pending".
create or replace function hris.leave_notify_approvers(p_requester uuid, p_type text, p_title text, p_body text,
                                                       p_href text)
returns void language sql security definer set search_path = '' as $$
  select hris.notify(array(select a.employee_id from public.approver_employees(p_requester) a),
                     p_type, 'pending', p_title, p_body, p_href);
$$;

-- adjustLeaveUsage(): keeps annual_used / sick_used in step with an approval
-- (p_sign = 1) or its undoing (p_sign = -1). Only those who may decide the
-- request (HR or the direct atasan, as PATCH /api/leave checks), and only when
-- the request's status matches the direction.
create or replace function hris.leave_apply_usage(p_request uuid, p_sign int) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r public.leave_requests;
  v_col text;
  v_delta int;
begin
  select * into r from public.leave_requests where id = p_request;
  if not found then return; end if;
  if not (public.has_perm('employees.manage') or public.is_hr() or public.is_manager_of(r.employee_id)) then
    raise exception 'forbidden_or_failed';
  end if;
  if (p_sign > 0) <> (r.status = 'approved') then return; end if;
  v_col := case r.type::text when 'annual' then 'annual_used' when 'sick' then 'sick_used' end;
  if v_col is null then return; end if; -- unpaid / tukar-libur / company draw from neither counter
  v_delta := sign(p_sign)::int * coalesce(r.days, 0);

  if not exists (select 1 from public.leave_balances where employee_id = r.employee_id) then
    if v_delta > 0 then
      if v_col = 'annual_used' then
        insert into public.leave_balances (employee_id, annual_used) values (r.employee_id, v_delta);
      else
        insert into public.leave_balances (employee_id, sick_used) values (r.employee_id, v_delta);
      end if;
    end if;
    return;
  end if;
  if v_col = 'annual_used' then
    update public.leave_balances set annual_used = greatest(0, coalesce(annual_used, 0) + v_delta)
     where employee_id = r.employee_id;
  else
    update public.leave_balances set sick_used = greatest(0, coalesce(sick_used, 0) + v_delta)
     where employee_id = r.employee_id;
  end if;
end;
$$;

-- readTabunganBalance(): the saved days (0 without a balance row). Null when the
-- caller may not see this employee's balance (HR, the employee, the atasan may);
-- the caller then skips the check and RLS refuses the write anyway.
create or replace function hris.tabungan_balance(p_employee uuid) returns int
language sql stable security definer set search_path = '' as $$
  select case
           when p_employee is null then null
           when public.is_hr() or p_employee = public.my_employee_id() or public.is_manager_of(p_employee)
             then coalesce((select b.tabungan_libur from public.leave_balances b where b.employee_id = p_employee), 0)
         end;
$$;

-- adjustTabungan(): applies (p_sign = 1) or reverses (p_sign = -1) an entry on
-- the cached balance, never below zero. Only those RLS lets decide the entry
-- (HR or the direct atasan), and only when its status matches the direction.
create or replace function hris.tabungan_apply(p_entry uuid, p_sign int) returns void
language plpgsql security definer set search_path = '' as $$
declare
  t public.tabungan_libur_entries;
  v_delta int;
begin
  select * into t from public.tabungan_libur_entries where id = p_entry;
  if not found then return; end if;
  if not (public.is_hr() or public.is_manager_of(t.employee_id)) then
    raise exception 'forbidden_or_failed';
  end if;
  if (p_sign > 0) <> (t.status = 'approved') then return; end if;
  v_delta := sign(p_sign)::int * case when t.kind = 'deposit' then 1 else -1 end * coalesce(t.days, 1);
  insert into public.leave_balances (employee_id, tabungan_libur)
  values (t.employee_id, greatest(0, v_delta))
  on conflict (employee_id) do update
    set tabungan_libur = greatest(0, coalesce(public.leave_balances.tabungan_libur, 0) + v_delta);
end;
$$;

-- ---- page data (src/app/(dashboard)/leave/page.tsx) ---------------------------
-- The tenure rule (applyTenureQuota, tenure anchors) runs in the island with the
-- same lib/leave-policy.ts code, from `employees[].joinDate` and `contractStarts`.

create or replace function hris.leave_page() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'today', hris.wita(now())::date,
    'requests', coalesce((select jsonb_agg(hris.leave_json(r) order by r.requested_at desc, r.id)
                            from public.leave_requests r), '[]'::jsonb),
    'balances', coalesce((select jsonb_agg(jsonb_build_object(
        'employeeId', b.employee_id, 'annualQuota', coalesce(b.annual_quota, 0),
        'annualUsed', coalesce(b.annual_used, 0), 'sickUsed', coalesce(b.sick_used, 0),
        'tabunganLibur', coalesce(b.tabungan_libur, 0)) order by b.employee_id)
        from public.leave_balances b), '[]'::jsonb),
    'tabungan', coalesce((select jsonb_agg(hris.tabungan_json(t) order by t.requested_at desc, t.id)
                            from public.tabungan_libur_entries t), '[]'::jsonb),
    'employees', coalesce((select jsonb_agg(jsonb_build_object(
        'id', e.id, 'name', e.name, 'team', e.team, 'position', coalesce(e.position, ''),
        'managerId', e.manager_id, 'status', e.status, 'joinDate', e.join_date) order by e.id)
        from public.employees e), '[]'::jsonb),
    'contractStarts', coalesce((select jsonb_object_agg(c.employee_id, c.start_date)
        from (select employee_id, min(start_date) as start_date from public.employee_contracts
               group by employee_id) c), '{}'::jsonb)
  );
$$;

-- ---- POST /api/leave ----------------------------------------------------------
-- `_check`: validate only (the API uploads a data-URL proof between the check
-- and the insert, as the Next.js route did).

create or replace function hris.leave_create(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_emp text := p ->> 'employeeId';
  v_type text := p ->> 'type';
  v_start text := p ->> 'startDate';
  v_end text := p ->> 'endDate';
  v_proof text;
  r public.leave_requests;
  e record;
begin
  if not hris.leave_truthy(p -> 'employeeId') then
    return jsonb_build_object('_status', 400, 'error', 'employee_required');
  end if;
  if jsonb_typeof(p -> 'type') is distinct from 'string'
     or v_type not in ('annual', 'sick', 'unpaid', 'tukar-libur', 'company') then
    return jsonb_build_object('_status', 400, 'error', 'invalid_type');
  end if;
  if coalesce(v_start, '') !~ '^\d{4}-\d{2}-\d{2}$' or coalesce(v_end, '') !~ '^\d{4}-\d{2}-\d{2}$' then
    return jsonb_build_object('_status', 400, 'error', 'invalid_dates');
  end if;
  if v_end < v_start then
    return jsonb_build_object('_status', 400, 'error', 'end_before_start');
  end if;

  if hris.leave_truthy(p -> 'proofPath') then
    if not hris.leave_valid_proof_path(p -> 'proofPath', v_emp) then
      return jsonb_build_object('_status', 400, 'error', 'invalid_path');
    end if;
    v_proof := p ->> 'proofPath';
  end if;
  if p -> '_check' = 'true'::jsonb then
    return jsonb_build_object('ok', true);
  end if;

  begin
    insert into public.leave_requests (employee_id, type, start_date, end_date, days, reason, status, proof_path)
    values (v_emp::uuid, v_type::public.leave_type_t, v_start::date, v_end::date,
            greatest(1, v_end::date - v_start::date + 1), hris.leave_trim(p ->> 'reason'), 'pending', v_proof)
    returning * into r;
  exception when others then
    -- RLS refuses requests for someone else (non-HR), and impossible dates fail here.
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;

  select name, team into e from public.employees where id = r.employee_id;
  if e.team is not null then
    perform hris.leave_notify_approvers(r.employee_id, 'leave',
      coalesce(e.name, 'Karyawan') || ' mengajukan ' || lower(hris.leave_label(v_type)),
      hris.fmt_date(r.start_date) || '–' || hris.fmt_date(r.end_date) || ' · perlu persetujuan Anda', '/leave');
  end if;
  return jsonb_build_object('ok', true, 'request', hris.leave_json(r));
end;
$$;

-- ---- PUT /api/leave: the requester fixes and resubmits ---------------------------

create or replace function hris.leave_revise(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_type text := p ->> 'type';
  v_start text := p ->> 'startDate';
  v_end text := p ->> 'endDate';
  v_me uuid := public.my_employee_id();
  prev public.leave_requests;
  r public.leave_requests;
  v_proof text;
begin
  if not hris.leave_truthy(p -> 'id') then
    return jsonb_build_object('_status', 400, 'error', 'id_required');
  end if;
  if jsonb_typeof(p -> 'type') is distinct from 'string'
     or v_type not in ('annual', 'sick', 'unpaid', 'tukar-libur', 'company') then
    return jsonb_build_object('_status', 400, 'error', 'invalid_type');
  end if;
  if coalesce(v_start, '') !~ '^\d{4}-\d{2}-\d{2}$' or coalesce(v_end, '') !~ '^\d{4}-\d{2}-\d{2}$' then
    return jsonb_build_object('_status', 400, 'error', 'invalid_dates');
  end if;
  if v_end < v_start then
    return jsonb_build_object('_status', 400, 'error', 'end_before_start');
  end if;

  begin
    select * into prev from public.leave_requests where id = (p ->> 'id')::uuid;
  exception when others then
    prev := null;
  end;
  if prev.id is null then return jsonb_build_object('_status', 404, 'error', 'not_found'); end if;

  -- revisionGuard(): only the owner, and only while pending or rejected.
  if v_me is null or prev.employee_id is distinct from v_me then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;
  if prev.status not in ('pending', 'rejected') then
    return jsonb_build_object('_status', 400, 'error', 'already_decided');
  end if;

  -- A new attachment replaces the old one; without one, the old one stays.
  v_proof := prev.proof_path;
  if hris.leave_truthy(p -> 'proofPath') then
    if not hris.leave_valid_proof_path(p -> 'proofPath', prev.employee_id::text) then
      return jsonb_build_object('_status', 400, 'error', 'invalid_path');
    end if;
    v_proof := p ->> 'proofPath';
  end if;

  begin
    update public.leave_requests set
      type = v_type::public.leave_type_t,
      start_date = v_start::date,
      end_date = v_end::date,
      days = greatest(1, v_end::date - v_start::date + 1),
      reason = hris.leave_trim(p ->> 'reason'),
      proof_path = v_proof,
      -- revisionReset(): back to the approvers from scratch.
      status = 'pending',
      approver = null,
      rejection_reason = null,
      manager_approver = null,
      manager_approved_at = null,
      hr_approver = null,
      hr_approved_at = null,
      revision_note = hris.leave_trim(prev.rejection_reason)
    where id = prev.id
    returning * into r;
  exception when others then
    r := null;
  end;
  if r.id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;

  perform hris.leave_notify_approvers(prev.employee_id, 'leave',
    hris.my_name() || ' memperbaiki pengajuan cuti/izin',
    hris.fmt_date(r.start_date) || '–' || hris.fmt_date(r.end_date) || ' · perlu ditinjau ulang', '/leave');
  return jsonb_build_object('ok', true, 'request', hris.leave_json(r));
end;
$$;

-- ---- PATCH /api/leave: dual approval (atasan first, then HR) ---------------------
-- applyApproval() of src/lib/approval.ts, then the balance and the notifications.

create or replace function hris.leave_decide(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_action text := p ->> 'action';
  v_reason text := hris.leave_trim(p ->> 'reason');
  v_name text := hris.my_name();
  prev public.leave_requests;
  r public.leave_requests;
  e record;
  v_hr boolean;
  v_mgr boolean;
  v_need_mgr boolean;
  v_new text;
  v_label text;
  v_range text;
begin
  if not hris.leave_truthy(p -> 'id') then
    return jsonb_build_object('_status', 400, 'error', 'id_required');
  end if;
  if v_action is null or v_action not in ('approve', 'reject', 'reset') then
    return jsonb_build_object('_status', 400, 'error', 'invalid_input');
  end if;
  -- B1: a rejection always carries its reason.
  if v_action = 'reject' and v_reason is null then
    return jsonb_build_object('_status', 400, 'error', 'reason_required');
  end if;

  begin
    select * into prev from public.leave_requests where id = (p ->> 'id')::uuid;
  exception when others then
    prev := null;
  end;
  if prev.id is null then return jsonb_build_object('_status', 404, 'error', 'not_found'); end if;
  select team into e from public.employees where id = prev.employee_id;

  -- HR/admin fill the HR slot; otherwise the direct atasan fills the manager slot.
  v_hr := public.has_perm('employees.manage');
  v_mgr := coalesce(public.is_manager_of(prev.employee_id), false);
  if v_action = 'reset' and not v_hr then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;
  if v_action <> 'reset' and not v_hr and not v_mgr then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;
  v_need_mgr := coalesce(public.employee_requires_manager(prev.employee_id), false);

  begin
    if v_action = 'reset' then
      v_new := 'pending';
      update public.leave_requests set status = 'pending', approver = null, rejection_reason = null,
        manager_approver = null, manager_approved_at = null, hr_approver = null, hr_approved_at = null
      where id = prev.id returning * into r;
    elsif prev.status <> 'pending' then
      return jsonb_build_object('_status', 400, 'error', 'already_decided');
    elsif v_action = 'reject' then
      v_new := 'rejected';
      update public.leave_requests set status = 'rejected', approver = v_name, rejection_reason = v_reason
      where id = prev.id returning * into r;
    elsif not v_hr then
      if prev.manager_approver is not null then
        return jsonb_build_object('_status', 400, 'error', 'already_decided');
      end if;
      -- The atasan never completes a request alone: HR still finalises.
      v_new := 'pending';
      update public.leave_requests set manager_approver = v_name, manager_approved_at = now()
      where id = prev.id returning * into r;
    elsif v_need_mgr and prev.manager_approver is null then
      if not v_mgr then
        return jsonb_build_object('_status', 400, 'error', 'awaiting_manager');
      end if;
      -- HR who is also the direct atasan: one tap covers both steps.
      v_new := 'approved';
      update public.leave_requests set manager_approver = v_name, manager_approved_at = now(),
        hr_approver = v_name, hr_approved_at = now(), status = 'approved', approver = v_name
      where id = prev.id returning * into r;
    else
      v_new := 'approved';
      update public.leave_requests set hr_approver = v_name, hr_approved_at = now(), status = 'approved',
        approver = v_name
      where id = prev.id returning * into r;
    end if;
  exception when others then
    r := null;
  end;
  if r.id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;

  -- annual_used / sick_used follow the request only when fully approved (or undone).
  if prev.status <> 'approved' and v_new = 'approved' then
    perform hris.leave_apply_usage(r.id, 1);
  elsif prev.status = 'approved' and v_new <> 'approved' then
    perform hris.leave_apply_usage(r.id, -1);
  end if;

  v_label := hris.leave_label(r.type::text);
  v_range := hris.fmt_date(r.start_date) || '–' || hris.fmt_date(r.end_date);
  if v_new in ('approved', 'rejected') then
    perform hris.notify(array[r.employee_id], 'leave', v_new,
      v_label || ' ' || case when v_new = 'approved' then 'disetujui' else 'ditolak' end,
      v_range
        || case when r.approver is not null then ' · oleh ' || r.approver else '' end
        || case when v_new = 'rejected' and r.rejection_reason is not null then ' · "' || r.rejection_reason || '"' else '' end
        || case when v_new = 'rejected' then ' · Buka untuk perbaiki & kirim ulang' else '' end,
      '/leave');
  elsif v_action = 'approve' and not v_hr then
    perform hris.notify(array[r.employee_id], 'leave', 'pending', v_label || ' disetujui atasan',
      v_range || ' · oleh ' || v_name || ' — menunggu HR', '/leave');
    if e.team is not null then
      perform hris.leave_notify_approvers(r.employee_id, 'leave', v_label || ' menunggu persetujuan HR',
        v_range || ' · sudah disetujui atasan', '/leave');
    end if;
  end if;
  return jsonb_build_object('ok', true, 'request', hris.leave_json(r));
end;
$$;

-- ---- POST /api/tabungan: withdrawal by the employee, or a manual HR deposit ----
-- `_check`: validate only (see leave_create). `proofPath` is set by the API after
-- it stored a data-URL proof in `tabungan-proofs`.

create or replace function hris.tabungan_create(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_emp text := p ->> 'employeeId';
  v_kind text := p ->> 'kind';
  v_date text := p ->> 'eventDate';
  v_days numeric := hris.tabungan_days(p -> 'days');
  v_emp_id uuid;
  v_balance int;
  v_proof text;
  t public.tabungan_libur_entries;
  e record;
begin
  if not hris.leave_truthy(p -> 'employeeId') then
    return jsonb_build_object('_status', 400, 'error', 'employee_required');
  end if;
  if jsonb_typeof(p -> 'kind') is distinct from 'string' or v_kind not in ('deposit', 'withdrawal') then
    return jsonb_build_object('_status', 400, 'error', 'invalid_kind');
  end if;
  if coalesce(v_date, '') !~ '^\d{4}-\d{2}-\d{2}$' then
    return jsonb_build_object('_status', 400, 'error', 'invalid_date');
  end if;

  begin
    v_emp_id := v_emp::uuid;
  exception when others then
    v_emp_id := null;
  end;
  -- A withdrawal can't exceed the saved balance.
  if v_kind = 'withdrawal' then
    v_balance := hris.tabungan_balance(v_emp_id);
    if v_balance is not null and v_days > v_balance then
      return jsonb_build_object('_status', 400, 'error', 'insufficient_balance', 'balance', v_balance);
    end if;
  end if;

  if hris.leave_truthy(p -> 'proofPath') then
    if not hris.leave_valid_proof_path(p -> 'proofPath', v_emp) then
      return jsonb_build_object('_status', 400, 'error', 'invalid_path');
    end if;
    v_proof := p ->> 'proofPath';
  end if;
  if p -> '_check' = 'true'::jsonb then
    return jsonb_build_object('ok', true);
  end if;

  begin
    insert into public.tabungan_libur_entries (employee_id, kind, days, event_date, reason, source, status, proof_path)
    values (v_emp_id, v_kind, v_days::int, v_date::date, hris.leave_trim(p ->> 'reason'), 'manual', 'pending', v_proof)
    returning * into t;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;

  select name, team into e from public.employees where id = t.employee_id;
  if e.team is not null then
    perform hris.leave_notify_approvers(t.employee_id, 'tabungan',
      coalesce(e.name, 'Karyawan') || ' mengajukan '
        || case when v_kind = 'deposit' then 'setor tabungan libur' else 'pencairan tabungan libur' end,
      hris.fmt_date(t.event_date) || ' · ' || t.days || ' hari · perlu persetujuan Anda', '/shifts');
  end if;
  return jsonb_build_object('ok', true, 'request', hris.tabungan_json(t));
end;
$$;

-- ---- PATCH /api/tabungan: approve / reject, keeping the cached balance in step --

create or replace function hris.tabungan_decide(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_status text := p ->> 'status';
  v_reason text := hris.leave_trim(p ->> 'reason');
  prev public.tabungan_libur_entries;
  t public.tabungan_libur_entries;
  v_balance int;
begin
  if not hris.leave_truthy(p -> 'id') then
    return jsonb_build_object('_status', 400, 'error', 'id_required');
  end if;
  if v_status is null or v_status not in ('pending', 'approved', 'rejected') then
    return jsonb_build_object('_status', 400, 'error', 'invalid_status');
  end if;
  -- B1: a rejection always carries its reason.
  if v_status = 'rejected' and v_reason is null then
    return jsonb_build_object('_status', 400, 'error', 'reason_required');
  end if;

  begin
    select * into prev from public.tabungan_libur_entries where id = (p ->> 'id')::uuid;
  exception when others then
    prev := null;
  end;
  if prev.id is null then return jsonb_build_object('_status', 404, 'error', 'not_found'); end if;

  -- Approving a withdrawal must not overdraw the bank.
  if prev.status <> 'approved' and v_status = 'approved' and prev.kind = 'withdrawal' then
    v_balance := hris.tabungan_balance(prev.employee_id);
    if v_balance is not null and coalesce(prev.days, 1) > v_balance then
      return jsonb_build_object('_status', 400, 'error', 'insufficient_balance', 'balance', v_balance);
    end if;
  end if;

  begin
    update public.tabungan_libur_entries set
      status = v_status::public.request_status_t,
      approver = hris.leave_trim(p ->> 'approver'),
      rejection_reason = case when v_status = 'rejected' then v_reason end,
      decided_at = case when v_status = 'pending' then null else now() end
    where id = prev.id
    returning * into t;
  exception when others then
    t := null;
  end;
  if t.id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;

  -- The cached-balance delta, exactly once per transition.
  if prev.status <> 'approved' and v_status = 'approved' then
    perform hris.tabungan_apply(t.id, 1);
  elsif prev.status = 'approved' and v_status <> 'approved' then
    perform hris.tabungan_apply(t.id, -1);
  end if;

  if v_status in ('approved', 'rejected') then
    perform hris.notify(array[t.employee_id], 'tabungan', v_status,
      case when prev.kind = 'deposit' then 'Setoran' else 'Pencairan' end || ' tabungan libur '
        || case when v_status = 'approved' then 'disetujui' else 'ditolak' end,
      hris.fmt_date(t.event_date) || ' · ' || coalesce(prev.days, 1) || ' hari'
        || case when t.approver is not null then ' · oleh ' || t.approver else '' end
        || case when v_status = 'rejected' and t.rejection_reason is not null then ' · "' || t.rejection_reason || '"' else '' end,
      '/shifts');
  end if;
  return jsonb_build_object('ok', true, 'request', hris.tabungan_json(t));
end;
$$;

-- ---- grants --------------------------------------------------------------------

revoke all on function hris.leave_json(public.leave_requests) from public, anon;
revoke all on function hris.tabungan_json(public.tabungan_libur_entries) from public, anon;
revoke all on function hris.leave_truthy(jsonb) from public, anon;
revoke all on function hris.leave_trim(text) from public, anon;
revoke all on function hris.leave_valid_proof_path(jsonb, text) from public, anon;
revoke all on function hris.leave_label(text) from public, anon;
revoke all on function hris.tabungan_days(jsonb) from public, anon;
revoke all on function hris.leave_notify_approvers(uuid, text, text, text, text) from public, anon;
revoke all on function hris.leave_apply_usage(uuid, int) from public, anon;
revoke all on function hris.tabungan_balance(uuid) from public, anon;
revoke all on function hris.tabungan_apply(uuid, int) from public, anon;
revoke all on function hris.leave_page() from public, anon;
revoke all on function hris.leave_create(jsonb) from public, anon;
revoke all on function hris.leave_revise(jsonb) from public, anon;
revoke all on function hris.leave_decide(jsonb) from public, anon;
revoke all on function hris.tabungan_create(jsonb) from public, anon;
revoke all on function hris.tabungan_decide(jsonb) from public, anon;

grant execute on function hris.leave_json(public.leave_requests) to authenticated;
grant execute on function hris.tabungan_json(public.tabungan_libur_entries) to authenticated;
grant execute on function hris.leave_truthy(jsonb) to authenticated;
grant execute on function hris.leave_trim(text) to authenticated;
grant execute on function hris.leave_valid_proof_path(jsonb, text) to authenticated;
grant execute on function hris.leave_label(text) to authenticated;
grant execute on function hris.tabungan_days(jsonb) to authenticated;
grant execute on function hris.leave_notify_approvers(uuid, text, text, text, text) to authenticated;
grant execute on function hris.leave_apply_usage(uuid, int) to authenticated;
grant execute on function hris.tabungan_balance(uuid) to authenticated;
grant execute on function hris.tabungan_apply(uuid, int) to authenticated;
grant execute on function hris.leave_page() to authenticated;
grant execute on function hris.leave_create(jsonb) to authenticated;
grant execute on function hris.leave_revise(jsonb) to authenticated;
grant execute on function hris.leave_decide(jsonb) to authenticated;
grant execute on function hris.tabungan_create(jsonb) to authenticated;
grant execute on function hris.tabungan_decide(jsonb) to authenticated;
