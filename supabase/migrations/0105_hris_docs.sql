-- =============================================================================
-- 0105 · Perjalanan dinas, dokumen perusahaan, surat keluar, inventaris
--        for the Rust API (Astro + Rust rewrite)
-- -----------------------------------------------------------------------------
-- The Rust API serves /api/travel, /api/documents, /api/letters and
-- /api/inventory at the same addresses, with the same bodies, status codes and
-- error codes as the Next.js route handlers, so the copied components work
-- unchanged. Each route is one function here; a reply may carry `_status`,
-- which the API turns into the HTTP status and strips.
--
-- Every function is SECURITY INVOKER: the RLS policies of travel_requests,
-- company_documents, outgoing_letters and inventory_items decide exactly as
-- they do for the Next.js app. Notifications go through hris.notify /
-- hris.notify_perm (0094), the only DEFINER part.
--
-- Purely additive: functions only, nothing the Next.js app uses changes.
-- =============================================================================

-- ---- helpers ----------------------------------------------------------------

-- A text as uuid, or null when it is not one (PostgREST answered such ids with an error).
create or replace function hris.docs_uuid(p_text text) returns uuid
language sql immutable set search_path = '' as $$
  select case when p_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then p_text::uuid end;
$$;

-- isValidUploadedPath() of the web app: exactly `<folder>/<uuid>.<ext>`, ext from the list.
create or replace function hris.docs_upload_path_ok(p_path text, p_folder text, p_exts text[]) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(
    p_path is not null
    and cardinality(string_to_array(p_path, '/')) = 2
    and split_part(p_path, '/', 1) = p_folder
    and split_part(p_path, '/', 2) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[^.]+$'
    and lower(substring(split_part(p_path, '/', 2) from '\.([^.]+)$')) = any(p_exts),
    false);
$$;

-- JavaScript's Number(value) for a JSON value; null stands for NaN (and ±Infinity).
create or replace function hris.docs_js_number(v jsonb) returns numeric
language plpgsql immutable set search_path = '' as $$
declare
  s text;
begin
  if v is null or jsonb_typeof(v) = 'null' then return 0; end if;
  if jsonb_typeof(v) = 'number' then return (v #>> '{}')::numeric; end if;
  if jsonb_typeof(v) = 'boolean' then return case when v = 'true'::jsonb then 1 else 0 end; end if;
  if jsonb_typeof(v) <> 'string' then return null; end if;
  s := btrim(v #>> '{}');
  if s = '' then return 0; end if;
  if s ~* '(inf|nan)' then return null; end if;
  return s::numeric;
exception when others then
  return null;
end;
$$;

-- money() of the travel route: absent/null/"" → 0; a valid amount in [0, 1e9] rounded; else null.
create or replace function hris.travel_money(v jsonb) returns numeric
language sql immutable set search_path = '' as $$
  select case when n is null or n < 0 or n > 1000000000 then null else round(n) end
    from (select hris.docs_js_number(v) as n) x;
$$;

-- ---- JSON shapes (the mappers of src/lib/data.ts) ---------------------------

create or replace function hris.travel_json(r public.travel_requests) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', r.id, 'employeeId', r.employee_id, 'jobTitle', coalesce(r.job_title, ''),
    'purpose', coalesce(r.purpose, ''), 'destination', coalesce(r.destination, ''),
    'departureDate', r.departure_date, 'returnDate', r.return_date,
    'durationDays', coalesce(r.duration_days, 0),
    'transport', coalesce(r.transport::text, 'company_vehicle'), 'transportOther', r.transport_other,
    'accommodationRequired', coalesce(r.accommodation_required, false),
    'accommodationDetails', r.accommodation_details,
    'costTransport', coalesce(r.cost_transport, 0), 'costAccommodation', coalesce(r.cost_accommodation, 0),
    'costPerDiem', coalesce(r.cost_per_diem, 0), 'costOther', coalesce(r.cost_other, 0),
    'costTotal', coalesce(r.cost_total, 0),
    'advanceRequired', coalesce(r.advance_required, false), 'advanceAmount', coalesce(r.advance_amount, 0),
    'remarks', r.remarks, 'confirmed', coalesce(r.confirmed, false),
    'approvalPath', r.approval_path, 'revisionNote', r.revision_note,
    'status', r.status, 'approver', r.approver, 'rejectionReason', r.rejection_reason,
    'managerApprover', r.manager_approver, 'managerApprovedAt', r.manager_approved_at,
    'hrApprover', r.hr_approver, 'hrApprovedAt', r.hr_approved_at,
    'requestedAt', coalesce(to_jsonb(r.requested_at), '""'::jsonb)
  );
$$;

create or replace function hris.document_json(r public.company_documents) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', r.id, 'code', r.code, 'name', r.name, 'category', r.category,
    'docNumber', r.doc_number, 'issueDate', r.issue_date, 'expiryDate', r.expiry_date,
    'filePath', r.file_path, 'note', r.note,
    'createdAt', coalesce(to_jsonb(r.created_at), '""'::jsonb),
    'updatedAt', coalesce(to_jsonb(r.updated_at), '""'::jsonb)
  );
$$;

create or replace function hris.letter_json(r public.outgoing_letters) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', r.id, 'code', r.code, 'department', r.department,
    'seq', coalesce(r.seq, 0), 'year', coalesce(r.year, 0), 'month', coalesce(r.month, 0),
    'createdByName', r.created_by_name,
    'createdAt', coalesce(to_jsonb(r.created_at), '""'::jsonb),
    'title', r.title, 'photoPath', r.photo_path
  );
$$;

create or replace function hris.inventory_json(r public.inventory_items) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', r.id, 'code', r.code, 'name', r.name, 'company', coalesce(r.company, 'PMA'),
    'category', r.category, 'brand', r.brand, 'serialNo', r.serial_no,
    'quantity', coalesce(r.quantity, 0), 'unit', coalesce(r.unit, 'unit'),
    'condition', r.condition, 'status', r.status, 'location', r.location,
    'assignedTo', r.assigned_to, 'purchaseDate', r.purchase_date,
    'purchasePrice', coalesce(r.purchase_price, 0), 'photoPath', r.photo_path, 'note', r.note,
    'createdAt', coalesce(to_jsonb(r.created_at), '""'::jsonb),
    'updatedAt', coalesce(to_jsonb(r.updated_at), '""'::jsonb)
  );
$$;

-- =============================================================================
-- Perjalanan dinas
-- =============================================================================

-- Page data: requests (newest departure first; RLS scopes them), every employee
-- (inactive ones too, so old trips keep a name) and today's WITA date.
create or replace function hris.travel_page() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'today', hris.wita(now())::date,
    'requests', coalesce((select jsonb_agg(hris.travel_json(t) order by t.departure_date desc, t.id)
                            from public.travel_requests t), '[]'::jsonb),
    'employees', coalesce((select jsonb_agg(jsonb_build_object(
                              'id', e.id, 'name', e.name, 'position', coalesce(e.position, ''),
                              'managerId', e.manager_id, 'status', e.status) order by e.name, e.id)
                            from public.employees e), '[]'::jsonb)
  );
$$;

-- buildTravelRow() of the web app: validation and derived values, shared by
-- create and revise. Returns `{ "error": code }` or the snake_case columns.
create or replace function hris.travel_row(p jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_dep text := p ->> 'departureDate';
  v_ret text := p ->> 'returnDate';
  v_transport text := coalesce(p ->> 'transport', 'company_vehicle');
  v_days int;
  v_ct numeric := hris.travel_money(p -> 'costTransport');
  v_ca numeric := hris.travel_money(p -> 'costAccommodation');
  v_cp numeric := hris.travel_money(p -> 'costPerDiem');
  v_co numeric := hris.travel_money(p -> 'costOther');
  v_total numeric;
  v_adv_req boolean := coalesce(p -> 'advanceRequired' = 'true'::jsonb, false);
  v_adv_raw numeric := hris.travel_money(p -> 'advanceAmount');
  v_adv numeric;
  v_acc boolean := coalesce(p -> 'accommodationRequired' = 'true'::jsonb, false);
begin
  if btrim(coalesce(p ->> 'purpose', '')) = '' then return jsonb_build_object('error', 'purpose_required'); end if;
  if btrim(coalesce(p ->> 'destination', '')) = '' then return jsonb_build_object('error', 'destination_required'); end if;
  if coalesce(v_dep, '') !~ '^\d{4}-\d{2}-\d{2}$' or coalesce(v_ret, '') !~ '^\d{4}-\d{2}-\d{2}$' then
    return jsonb_build_object('error', 'invalid_dates');
  end if;
  if v_ret < v_dep then return jsonb_build_object('error', 'end_before_start'); end if;
  if v_transport not in ('company_vehicle', 'flight', 'train', 'other') then
    return jsonb_build_object('error', 'invalid_transport');
  end if;
  -- The employee's statement on the paper form, checked here too.
  if p -> 'confirmed' is distinct from 'true'::jsonb then
    return jsonb_build_object('error', 'confirmation_required');
  end if;
  begin
    v_days := v_ret::date - v_dep::date + 1;
  exception when others then
    return jsonb_build_object('error', 'invalid_dates');
  end;
  if v_days < 1 or v_days > 92 then return jsonb_build_object('error', 'out_of_range'); end if;
  if v_ct is null or v_ca is null or v_cp is null or v_co is null then
    return jsonb_build_object('error', 'invalid_amount');
  end if;
  v_total := v_ct + v_ca + v_cp + v_co;
  if v_adv_raw is null then return jsonb_build_object('error', 'invalid_amount'); end if;
  -- No advance asked for → the amount is forced to 0, whatever the form held.
  v_adv := case when v_adv_req then v_adv_raw else 0 end;
  if v_adv_req and v_adv <= 0 then return jsonb_build_object('error', 'advance_amount_required'); end if;
  if v_adv > v_total then return jsonb_build_object('error', 'advance_exceeds_total'); end if;

  return jsonb_build_object(
    'purpose', btrim(p ->> 'purpose'),
    'destination', btrim(p ->> 'destination'),
    'departure_date', v_dep,
    'return_date', v_ret,
    'duration_days', v_days,
    'transport', v_transport,
    'transport_other', case when v_transport = 'other' then nullif(btrim(coalesce(p ->> 'transportOther', '')), '') end,
    'accommodation_required', v_acc,
    'accommodation_details', case when v_acc then nullif(btrim(coalesce(p ->> 'accommodationDetails', '')), '') end,
    'cost_transport', v_ct,
    'cost_accommodation', v_ca,
    'cost_per_diem', v_cp,
    'cost_other', v_co,
    'cost_total', v_total,
    'advance_required', v_adv_req,
    'advance_amount', v_adv,
    'remarks', nullif(btrim(coalesce(p ->> 'remarks', '')), ''),
    'confirmed', true
  );
end;
$$;

-- validasiBukti(): the supervisor's approval is required, in the employee's own folder.
create or replace function hris.travel_proof_error(p_path text, p_employee text) returns text
language sql immutable set search_path = '' as $$
  select case
    when coalesce(p_path, '') = '' then 'approval_required'
    when not hris.docs_upload_path_ok(p_path, p_employee, array['jpg','jpeg','png','webp','heic','pdf']) then 'invalid_path'
  end;
$$;

-- POST /api/travel: request a business trip (for oneself; HR for anyone, by RLS).
create or replace function hris.travel_create(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_emp_text text := p ->> 'employeeId';
  v_row jsonb;
  v_err text;
  v_emp record;
  r public.travel_requests;
begin
  if coalesce(v_emp_text, '') = '' then return jsonb_build_object('_status', 400, 'error', 'employee_required'); end if;
  v_row := hris.travel_row(p);
  if v_row ? 'error' then return v_row || jsonb_build_object('_status', 400); end if;
  v_err := hris.travel_proof_error(p ->> 'approvalPath', v_emp_text);
  if v_err is not null then return jsonb_build_object('_status', 400, 'error', v_err); end if;

  -- Name and job title come from the employee record, not from the form; the
  -- title is a snapshot so the history stays right after a promotion.
  select e.name, e.position into v_emp from public.employees e where e.id = hris.docs_uuid(v_emp_text);
  if not found then return jsonb_build_object('_status', 400, 'error', 'unknown_employee'); end if;

  begin
    insert into public.travel_requests (
      employee_id, job_title, purpose, destination, departure_date, return_date, duration_days,
      transport, transport_other, accommodation_required, accommodation_details,
      cost_transport, cost_accommodation, cost_per_diem, cost_other, cost_total,
      advance_required, advance_amount, remarks, confirmed, approval_path, status
    ) values (
      v_emp_text::uuid, coalesce(nullif(btrim(v_emp.position), ''), '—'),
      v_row ->> 'purpose', v_row ->> 'destination',
      (v_row ->> 'departure_date')::date, (v_row ->> 'return_date')::date, (v_row ->> 'duration_days')::int,
      (v_row ->> 'transport')::public.travel_transport_t, v_row ->> 'transport_other',
      (v_row ->> 'accommodation_required')::boolean, v_row ->> 'accommodation_details',
      (v_row ->> 'cost_transport')::numeric, (v_row ->> 'cost_accommodation')::numeric,
      (v_row ->> 'cost_per_diem')::numeric, (v_row ->> 'cost_other')::numeric, (v_row ->> 'cost_total')::numeric,
      (v_row ->> 'advance_required')::boolean, (v_row ->> 'advance_amount')::numeric,
      v_row ->> 'remarks', true, p ->> 'approvalPath', 'pending'
    ) returning * into r;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;

  -- Approvers are whoever holds the permission, not the reporting line.
  perform hris.notify_perm('travel.approve', 'travel',
    coalesce(v_emp.name, 'Karyawan') || ' mengajukan perjalanan dinas',
    r.destination || ' · ' || hris.fmt_date(r.departure_date) || ' · ' || r.duration_days || ' hari · perlu persetujuan Anda',
    '/travel', r.employee_id);
  return jsonb_build_object('ok', true, 'request', hris.travel_json(r));
end;
$$;

-- PATCH /api/travel: two-step decision, Ops (travel.approve) then final
-- (travel.finalize / employees.manage); also reset and "return for revision".
-- The stage comes from the row, never from the client; four eyes throughout.
create or replace function hris.travel_decide(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_action text := p ->> 'action';
  v_reason text := btrim(coalesce(p ->> 'reason', ''));
  v_me uuid := public.my_employee_id();
  v_name text := hris.my_name();
  v_ops boolean := public.has_perm('travel.approve');
  v_final boolean := public.has_perm('travel.finalize') or public.has_perm('employees.manage');
  v_stage text;
  v_status text;
  prev public.travel_requests;
  r public.travel_requests;
  v_note text;
begin
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'id_required'); end if;
  if v_action is null or v_action not in ('approve', 'reject', 'reset', 'revise') then
    return jsonb_build_object('_status', 400, 'error', 'invalid_input');
  end if;
  -- Rejecting and returning both need a reason the requester can act on.
  if v_action in ('reject', 'revise') and v_reason = '' then
    return jsonb_build_object('_status', 400, 'error', 'reason_required');
  end if;

  select * into prev from public.travel_requests where id = hris.docs_uuid(p ->> 'id');
  if not found then return jsonb_build_object('_status', 404, 'error', 'not_found'); end if;
  if not v_ops and not v_final then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;
  -- Four eyes: nobody decides their own request.
  if v_action <> 'reset' and prev.employee_id is not distinct from v_me then
    return jsonb_build_object('_status', 403, 'error', 'self_approval');
  end if;
  if v_action = 'reset' and not v_final then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;

  -- Return for revision: back to pending, signatures cleared, note kept.
  if v_action = 'revise' then
    begin
      update public.travel_requests set
        status = 'pending', approver = null, rejection_reason = null,
        manager_approver = null, manager_approved_at = null,
        hr_approver = null, hr_approved_at = null,
        revision_note = v_reason
      where id = prev.id
      returning * into r;
    exception when others then
      return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
    end;
    if r.id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;
    perform hris.notify(array[r.employee_id], 'travel', 'pending', 'Perjalanan dinas perlu revisi',
      r.destination || ' · ' || v_name || ': "' || v_reason || '"', '/travel');
    return jsonb_build_object('ok', true, 'request', hris.travel_json(r));
  end if;

  -- No Ops signature yet → step 1 (manager_* slot); else the final step (hr_* slot).
  v_stage := case when coalesce(prev.manager_approver, '') <> '' then 'hr' else 'manager' end;
  if v_action in ('approve', 'reject') then
    if v_stage = 'hr' and not v_final then
      return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
    end if;
    if v_stage = 'hr' and v_action = 'approve' and prev.manager_approver = v_name then
      return jsonb_build_object('_status', 400, 'error', 'distinct_approver');
    end if;
  end if;

  -- applyApproval() with managerRequired = true.
  if v_action <> 'reset' and prev.status <> 'pending' then
    return jsonb_build_object('_status', 400, 'error', 'already_decided');
  end if;
  v_status := case
    when v_action = 'reset' then 'pending'
    when v_action = 'reject' then 'rejected'
    when v_stage = 'manager' then 'pending'
    else 'approved' end;

  begin
    update public.travel_requests set
      status = v_status::public.request_status_t,
      approver = case
        when v_action = 'reset' then null
        when v_action = 'reject' or v_stage = 'hr' then v_name
        else approver end,
      rejection_reason = case
        when v_action = 'reset' then null
        when v_action = 'reject' then v_reason
        else rejection_reason end,
      manager_approver = case
        when v_action = 'reset' then null
        when v_action = 'approve' and v_stage = 'manager' then v_name
        else manager_approver end,
      manager_approved_at = case
        when v_action = 'reset' then null
        when v_action = 'approve' and v_stage = 'manager' then now()
        else manager_approved_at end,
      hr_approver = case
        when v_action = 'reset' then null
        when v_action = 'approve' and v_stage = 'hr' then v_name
        else hr_approver end,
      hr_approved_at = case
        when v_action = 'reset' then null
        when v_action = 'approve' and v_stage = 'hr' then now()
        else hr_approved_at end,
      -- A decision clears a revision note that may still be attached.
      revision_note = null
    where id = prev.id
    returning * into r;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  if r.id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;

  -- Step 1 done: the final approvers must act; the requester hears of the progress.
  if v_action = 'approve' and v_status = 'pending' then
    perform hris.notify_perm('travel.finalize', 'travel', 'Perjalanan dinas menunggu persetujuan akhir',
      r.destination || ' · ' || hris.fmt_date(r.departure_date) || ' · lolos tahap 1 (' || v_name || ') · perlu keputusan Anda',
      '/travel', v_me);
    perform hris.notify(array[r.employee_id], 'travel', 'pending', 'Perjalanan dinas lolos tahap 1',
      r.destination || ' · disetujui ' || v_name || ' · menunggu persetujuan akhir', '/travel');
  end if;

  if v_status in ('approved', 'rejected') then
    v_note := case when v_status = 'rejected' and coalesce(r.rejection_reason, '') <> ''
                   then ' · "' || r.rejection_reason || '"' else '' end;
    perform hris.notify(array[r.employee_id], 'travel', v_status,
      'Perjalanan dinas ' || case when v_status = 'approved' then 'disetujui' else 'ditolak' end,
      r.destination || ' · ' || hris.fmt_date(r.departure_date)
        || case when coalesce(r.approver, '') <> '' then ' · oleh ' || r.approver else '' end
        || v_note
        || case when v_status = 'rejected' then ' · Buka untuk perbaiki & kirim ulang' else '' end,
      '/travel');
  end if;

  return jsonb_build_object('ok', true, 'request', hris.travel_json(r));
end;
$$;

-- PUT /api/travel: the requester fixes their own pending or rejected request
-- and sends it again; it goes back to the approvers from scratch.
create or replace function hris.travel_revise(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_me uuid := public.my_employee_id();
  v_row jsonb;
  v_err text;
  prev public.travel_requests;
  r public.travel_requests;
begin
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'id_required'); end if;
  v_row := hris.travel_row(p);
  if v_row ? 'error' then return v_row || jsonb_build_object('_status', 400); end if;

  select * into prev from public.travel_requests where id = hris.docs_uuid(p ->> 'id');
  if not found then return jsonb_build_object('_status', 404, 'error', 'not_found'); end if;
  -- revisionGuard(): only the owner, and only while pending or after a rejection.
  if v_me is null or prev.employee_id is distinct from v_me then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;
  if prev.status not in ('pending', 'rejected') then
    return jsonb_build_object('_status', 400, 'error', 'already_decided');
  end if;
  v_err := hris.travel_proof_error(p ->> 'approvalPath', prev.employee_id::text);
  if v_err is not null then return jsonb_build_object('_status', 400, 'error', v_err); end if;

  begin
    update public.travel_requests set
      purpose = v_row ->> 'purpose',
      destination = v_row ->> 'destination',
      departure_date = (v_row ->> 'departure_date')::date,
      return_date = (v_row ->> 'return_date')::date,
      duration_days = (v_row ->> 'duration_days')::int,
      transport = (v_row ->> 'transport')::public.travel_transport_t,
      transport_other = v_row ->> 'transport_other',
      accommodation_required = (v_row ->> 'accommodation_required')::boolean,
      accommodation_details = v_row ->> 'accommodation_details',
      cost_transport = (v_row ->> 'cost_transport')::numeric,
      cost_accommodation = (v_row ->> 'cost_accommodation')::numeric,
      cost_per_diem = (v_row ->> 'cost_per_diem')::numeric,
      cost_other = (v_row ->> 'cost_other')::numeric,
      cost_total = (v_row ->> 'cost_total')::numeric,
      advance_required = (v_row ->> 'advance_required')::boolean,
      advance_amount = (v_row ->> 'advance_amount')::numeric,
      remarks = v_row ->> 'remarks',
      confirmed = true,
      approval_path = p ->> 'approvalPath',
      -- revisionReset(): back to the approvers from scratch; the reason of the
      -- rejection that triggered this revision is kept as context.
      status = 'pending', approver = null, rejection_reason = null,
      manager_approver = null, manager_approved_at = null,
      hr_approver = null, hr_approved_at = null,
      revision_note = nullif(btrim(coalesce(prev.rejection_reason, '')), '')
    where id = prev.id
    returning * into r;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  if r.id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;

  perform hris.notify_perm('travel.approve', 'travel',
    hris.my_name() || ' memperbaiki pengajuan perjalanan dinas',
    r.destination || ' · ' || hris.fmt_date(r.departure_date) || ' · perlu ditinjau ulang',
    '/travel', v_me);
  return jsonb_build_object('ok', true, 'request', hris.travel_json(r));
end;
$$;

-- =============================================================================
-- Dokumen perusahaan
-- =============================================================================

-- Page data: documents, newest code first (RLS: documents.view/manage or HR).
create or replace function hris.documents_page() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'docs', coalesce((select jsonb_agg(hris.document_json(d) order by d.code collate "C" desc)
                        from public.company_documents d), '[]'::jsonb)
  );
$$;

-- validate() of the documents route; `p_partial` = PATCH (only sent fields are checked).
create or replace function hris.document_error(p jsonb, p_partial boolean) returns text
language sql immutable set search_path = '' as $$
  select case
    when (not p_partial or p ? 'name') and btrim(coalesce(p ->> 'name', '')) = '' then 'name_required'
    when (not p_partial or p ? 'category')
         and coalesce(p ->> 'category', '') not in ('legal','perizinan','kontrak','keuangan','pajak','sdm','sop','sertifikat','lainnya')
      then 'invalid_category'
    when coalesce(p ->> 'issueDate', '') <> '' and p ->> 'issueDate' !~ '^\d{4}-\d{2}-\d{2}$' then 'invalid_date'
    when coalesce(p ->> 'expiryDate', '') <> '' and p ->> 'expiryDate' !~ '^\d{4}-\d{2}-\d{2}$' then 'invalid_date'
    when coalesce(p ->> 'filePath', '') <> ''
         and not hris.docs_upload_path_ok(p ->> 'filePath', 'files',
               array['pdf','jpg','jpeg','png','webp','doc','docx','xls','xlsx','pptx'])
      then 'invalid_path'
  end;
$$;

-- POST /api/documents. The code is made by the database (sequence default).
create or replace function hris.document_create(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_err text := hris.document_error(p, false);
  r public.company_documents;
begin
  if v_err is not null then return jsonb_build_object('_status', 400, 'error', v_err); end if;
  begin
    insert into public.company_documents (name, category, doc_number, issue_date, expiry_date, file_path, note)
    values (
      btrim(p ->> 'name'), (p ->> 'category')::public.document_category_t,
      nullif(btrim(coalesce(p ->> 'docNumber', '')), ''),
      nullif(p ->> 'issueDate', '')::date, nullif(p ->> 'expiryDate', '')::date,
      nullif(p ->> 'filePath', ''), nullif(btrim(coalesce(p ->> 'note', '')), '')
    ) returning * into r;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  return jsonb_build_object('ok', true, 'doc', hris.document_json(r));
end;
$$;

-- PATCH /api/documents: only the fields sent change.
create or replace function hris.document_update(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_err text;
  r public.company_documents;
begin
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'id_required'); end if;
  v_err := hris.document_error(p, true);
  if v_err is not null then return jsonb_build_object('_status', 400, 'error', v_err); end if;
  if not (p ?| array['name','category','docNumber','issueDate','expiryDate','filePath','note']) then
    return jsonb_build_object('_status', 400, 'error', 'nothing_to_update');
  end if;
  begin
    update public.company_documents d set
      name = case when p ? 'name' then btrim(p ->> 'name') else d.name end,
      category = case when p ? 'category' then (p ->> 'category')::public.document_category_t else d.category end,
      doc_number = case when p ? 'docNumber' then nullif(btrim(coalesce(p ->> 'docNumber', '')), '') else d.doc_number end,
      issue_date = case when p ? 'issueDate' then nullif(p ->> 'issueDate', '')::date else d.issue_date end,
      expiry_date = case when p ? 'expiryDate' then nullif(p ->> 'expiryDate', '')::date else d.expiry_date end,
      file_path = case when p ? 'filePath' then nullif(p ->> 'filePath', '') else d.file_path end,
      note = case when p ? 'note' then nullif(btrim(coalesce(p ->> 'note', '')), '') else d.note end
    where d.id = (p ->> 'id')::uuid
    returning * into r;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  if r.id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;
  return jsonb_build_object('ok', true, 'doc', hris.document_json(r));
end;
$$;

-- DELETE /api/documents: `{ id }`.
create or replace function hris.document_delete(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_id uuid;
begin
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'id_required'); end if;
  begin
    delete from public.company_documents where id = (p ->> 'id')::uuid returning id into v_id;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  if v_id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- =============================================================================
-- Surat keluar
-- =============================================================================

-- Page data: the outgoing-letter register, newest first (year, then number).
create or replace function hris.letters_page() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'letters', coalesce((select jsonb_agg(hris.letter_json(l) order by l.year desc, l.seq desc, l.id)
                           from public.outgoing_letters l), '[]'::jsonb)
  );
$$;

-- POST /api/letters: issue a number for a department. The number is made by
-- the insert trigger, in the same transaction, so two requests never share one.
create or replace function hris.letter_create(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  r public.outgoing_letters;
begin
  if not (public.has_perm('letters.manage') or public.has_perm('employees.manage')) then
    return jsonb_build_object('_status', 403, 'error', 'forbidden');
  end if;
  if coalesce(p ->> 'department', '') not in ('hr_ga', 'sales', 'finance', 'farm', 'factory') then
    return jsonb_build_object('_status', 400, 'error', 'invalid_input');
  end if;
  begin
    insert into public.outgoing_letters (department, created_by, created_by_name)
    values ((p ->> 'department')::public.letter_dept_t, auth.uid(), hris.my_name())
    returning * into r;
  exception when others then
    return jsonb_build_object('_status', 500, 'error', sqlerrm);
  end;
  return jsonb_build_object('_status', 201, 'letter', hris.letter_json(r));
end;
$$;

-- PATCH /api/letters: archive a letter (title + photo of the paper letter). The
-- photo lives in letter-files under the letter's own id. Returns the replaced
-- photo's path as `_replaced` (the API strips it; see the module docs).
create or replace function hris.letter_archive(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_id text := case when jsonb_typeof(p -> 'id') = 'string' then p ->> 'id' else '' end;
  v_title text := case when jsonb_typeof(p -> 'title') = 'string' then btrim(p ->> 'title') else '' end;
  v_old text;
  v_photo text;
  r public.outgoing_letters;
begin
  if not (public.has_perm('letters.manage') or public.has_perm('employees.manage')) then
    return jsonb_build_object('_status', 403, 'error', 'forbidden');
  end if;
  if v_id = '' then return jsonb_build_object('_status', 400, 'error', 'invalid_input'); end if;
  if v_title = '' or length(v_title) > 200 then return jsonb_build_object('_status', 400, 'error', 'title_required'); end if;

  select l.photo_path into v_old from public.outgoing_letters l where l.id = hris.docs_uuid(v_id);
  if not found then return jsonb_build_object('_status', 404, 'error', 'letter_not_found'); end if;

  -- A new photo is optional when editing; without one the old photo stays.
  v_photo := v_old;
  if jsonb_typeof(p -> 'photoPath') is distinct from 'null' and p ? 'photoPath'
     and (p ->> 'photoPath') is distinct from v_old then
    if not hris.docs_upload_path_ok(p ->> 'photoPath', v_id, array['webp','jpg','jpeg','png','heic']) then
      return jsonb_build_object('_status', 400, 'error', 'invalid_path');
    end if;
    v_photo := p ->> 'photoPath';
  end if;
  if v_photo is null then return jsonb_build_object('_status', 400, 'error', 'photo_required'); end if;

  begin
    update public.outgoing_letters set title = v_title, photo_path = v_photo, updated_at = now()
     where id = v_id::uuid
    returning * into r;
  exception when others then
    return jsonb_build_object('_status', 500, 'error', sqlerrm);
  end;
  if r.id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden'); end if;
  return jsonb_build_object('letter', hris.letter_json(r),
                            '_replaced', case when v_old is not null and v_old <> v_photo then v_old end);
end;
$$;

-- DELETE /api/letters?id=: cancel a wrongly issued number. The counter is not
-- lowered: a number that appeared once never points to a second letter.
create or replace function hris.letter_delete(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
begin
  if not (public.has_perm('letters.manage') or public.has_perm('employees.manage')) then
    return jsonb_build_object('_status', 403, 'error', 'forbidden');
  end if;
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'invalid_input'); end if;
  begin
    delete from public.outgoing_letters where id = (p ->> 'id')::uuid;
  exception when others then
    return jsonb_build_object('_status', 500, 'error', sqlerrm);
  end;
  return jsonb_build_object('ok', true);
end;
$$;

-- =============================================================================
-- Inventaris
-- =============================================================================

-- Page data: items (newest first) and the active employees an item can be lent to.
create or replace function hris.inventory_page() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(hris.inventory_json(i) order by i.created_at desc, i.code collate "C" desc)
                         from public.inventory_items i), '[]'::jsonb),
    'employees', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name) order by e.name, e.id)
                             from public.employees e where e.status = 'active'), '[]'::jsonb)
  );
$$;

-- validate() of the inventory route; `p_partial` = PATCH.
create or replace function hris.inventory_error(p jsonb, p_partial boolean) returns text
language plpgsql immutable set search_path = '' as $$
declare
  n numeric;
begin
  if p_partial and p ? 'name' and btrim(coalesce(p ->> 'name', '')) = '' then return 'name_required'; end if;
  if (not p_partial or p ? 'company') and coalesce(p ->> 'company', '') not in ('PMA', 'PMDN') then
    return 'invalid_company';
  end if;
  if (not p_partial or p ? 'category')
     and coalesce(p ->> 'category', '') not in ('LND','VEH','FMT','MCH','OFC','FUR','ELC','LVS','BIO','OTH') then
    return 'invalid_category';
  end if;
  if p ? 'condition' and coalesce(p ->> 'condition', '') not in ('baik', 'perlu_servis', 'rusak', 'hilang') then
    return 'invalid_condition';
  end if;
  if p ? 'status' and coalesce(p ->> 'status', '') not in ('tersedia', 'dipakai', 'perawatan', 'pensiun') then
    return 'invalid_status';
  end if;
  if p ? 'quantity' then
    n := hris.docs_js_number(p -> 'quantity');
    if n is null or n < 0 or n > 1000000 then return 'invalid_quantity'; end if;
  end if;
  if p ? 'purchasePrice' then
    n := hris.docs_js_number(p -> 'purchasePrice');
    if n is null or n < 0 then return 'invalid_price'; end if;
  end if;
  if coalesce(p ->> 'purchaseDate', '') <> '' and p ->> 'purchaseDate' !~ '^\d{4}-\d{2}-\d{2}$' then
    return 'invalid_date';
  end if;
  if coalesce(p ->> 'photoPath', '') <> ''
     and not hris.docs_upload_path_ok(p ->> 'photoPath', 'items', array['jpg','jpeg','png','webp']) then
    return 'invalid_path';
  end if;
  return null;
end;
$$;

-- POST /api/inventory. The asset code (<COMPANY>-<CATEGORY>-<nnnn>) is made by
-- the insert trigger; the wizard sends only company + category, so the name
-- defaults to the category's Indonesian label.
create or replace function hris.inventory_create(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_err text := hris.inventory_error(p, false);
  v_name text;
  r public.inventory_items;
begin
  if v_err is not null then return jsonb_build_object('_status', 400, 'error', v_err); end if;
  v_name := coalesce(nullif(btrim(coalesce(p ->> 'name', '')), ''),
    jsonb_build_object(
      'LND', 'Tanah & Bangunan', 'VEH', 'Kendaraan', 'FMT', 'Mesin & Alat Pertanian',
      'MCH', 'Mesin & Peralatan Pabrik', 'OFC', 'Peralatan Kantor & IT', 'FUR', 'Furnitur & Perlengkapan',
      'ELC', 'Instalasi Listrik & Utilitas', 'LVS', 'Fasilitas & Peralatan Ternak', 'BIO', 'Aset Biologis',
      'OTH', 'Lainnya') ->> (p ->> 'category'));
  begin
    insert into public.inventory_items (
      name, company, category, brand, serial_no, quantity, unit, condition, status, location,
      assigned_to, purchase_date, purchase_price, photo_path, note
    ) values (
      v_name, p ->> 'company', p ->> 'category',
      case when p ? 'brand' then nullif(btrim(coalesce(p ->> 'brand', '')), '') end,
      case when p ? 'serialNo' then nullif(btrim(coalesce(p ->> 'serialNo', '')), '') end,
      case when p ? 'quantity' then floor(hris.docs_js_number(p -> 'quantity'))::int else 1 end,
      case when p ? 'unit' then coalesce(nullif(btrim(coalesce(p ->> 'unit', '')), ''), 'unit') else 'unit' end,
      coalesce((p ->> 'condition')::public.inventory_condition_t, 'baik'),
      coalesce((p ->> 'status')::public.inventory_status_t, 'tersedia'),
      case when p ? 'location' then nullif(btrim(coalesce(p ->> 'location', '')), '') end,
      nullif(p ->> 'assignedTo', '')::uuid,
      nullif(p ->> 'purchaseDate', '')::date,
      case when p ? 'purchasePrice' then greatest(0, coalesce(hris.docs_js_number(p -> 'purchasePrice'), 0)) else 0 end,
      nullif(p ->> 'photoPath', ''),
      case when p ? 'note' then nullif(btrim(coalesce(p ->> 'note', '')), '') end
    ) returning * into r;
  exception
    when unique_violation then
      return jsonb_build_object('_status', 409, 'error', 'code_conflict');
    when others then
      return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  return jsonb_build_object('ok', true, 'item', hris.inventory_json(r));
end;
$$;

-- PATCH /api/inventory: only the fields sent change.
create or replace function hris.inventory_update(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_err text;
  r public.inventory_items;
begin
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'id_required'); end if;
  v_err := hris.inventory_error(p, true);
  if v_err is not null then return jsonb_build_object('_status', 400, 'error', v_err); end if;
  if not (p ?| array['name','company','category','brand','serialNo','quantity','unit','condition','status',
                     'location','assignedTo','purchaseDate','purchasePrice','photoPath','note']) then
    return jsonb_build_object('_status', 400, 'error', 'nothing_to_update');
  end if;
  begin
    update public.inventory_items i set
      name = case when p ? 'name' then btrim(p ->> 'name') else i.name end,
      company = case when p ? 'company' then p ->> 'company' else i.company end,
      category = case when p ? 'category' then p ->> 'category' else i.category end,
      brand = case when p ? 'brand' then nullif(btrim(coalesce(p ->> 'brand', '')), '') else i.brand end,
      serial_no = case when p ? 'serialNo' then nullif(btrim(coalesce(p ->> 'serialNo', '')), '') else i.serial_no end,
      quantity = case when p ? 'quantity' then floor(hris.docs_js_number(p -> 'quantity'))::int else i.quantity end,
      unit = case when p ? 'unit' then coalesce(nullif(btrim(coalesce(p ->> 'unit', '')), ''), 'unit') else i.unit end,
      condition = case when p ? 'condition' then (p ->> 'condition')::public.inventory_condition_t else i.condition end,
      status = case when p ? 'status' then (p ->> 'status')::public.inventory_status_t else i.status end,
      location = case when p ? 'location' then nullif(btrim(coalesce(p ->> 'location', '')), '') else i.location end,
      assigned_to = case when p ? 'assignedTo' then nullif(p ->> 'assignedTo', '')::uuid else i.assigned_to end,
      purchase_date = case when p ? 'purchaseDate' then nullif(p ->> 'purchaseDate', '')::date else i.purchase_date end,
      purchase_price = case when p ? 'purchasePrice'
                            then greatest(0, coalesce(hris.docs_js_number(p -> 'purchasePrice'), 0))
                            else i.purchase_price end,
      photo_path = case when p ? 'photoPath' then nullif(p ->> 'photoPath', '') else i.photo_path end,
      note = case when p ? 'note' then nullif(btrim(coalesce(p ->> 'note', '')), '') else i.note end
    where i.id = (p ->> 'id')::uuid
    returning * into r;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  if r.id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;
  return jsonb_build_object('ok', true, 'item', hris.inventory_json(r));
end;
$$;

-- DELETE /api/inventory: `{ id }`.
create or replace function hris.inventory_delete(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_id uuid;
begin
  if coalesce(p ->> 'id', '') = '' then return jsonb_build_object('_status', 400, 'error', 'id_required'); end if;
  begin
    delete from public.inventory_items where id = (p ->> 'id')::uuid returning id into v_id;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  if v_id is null then return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---- grants -----------------------------------------------------------------

do $$
declare
  f text;
begin
  foreach f in array array[
    'hris.docs_uuid(text)', 'hris.docs_upload_path_ok(text, text, text[])', 'hris.docs_js_number(jsonb)',
    'hris.travel_money(jsonb)', 'hris.travel_json(public.travel_requests)',
    'hris.document_json(public.company_documents)', 'hris.letter_json(public.outgoing_letters)',
    'hris.inventory_json(public.inventory_items)',
    'hris.travel_page()', 'hris.travel_row(jsonb)', 'hris.travel_proof_error(text, text)',
    'hris.travel_create(jsonb)', 'hris.travel_decide(jsonb)', 'hris.travel_revise(jsonb)',
    'hris.documents_page()', 'hris.document_error(jsonb, boolean)', 'hris.document_create(jsonb)',
    'hris.document_update(jsonb)', 'hris.document_delete(jsonb)',
    'hris.letters_page()', 'hris.letter_create(jsonb)', 'hris.letter_archive(jsonb)', 'hris.letter_delete(jsonb)',
    'hris.inventory_page()', 'hris.inventory_error(jsonb, boolean)', 'hris.inventory_create(jsonb)',
    'hris.inventory_update(jsonb)', 'hris.inventory_delete(jsonb)'
  ] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
