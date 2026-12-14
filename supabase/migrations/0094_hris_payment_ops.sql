-- =============================================================================
-- 0094 · Payment requests for the Rust API (Astro + Rust rewrite)
-- -----------------------------------------------------------------------------
-- The Rust API runs every operation as the signed-in user (0091). The payment
-- module needs a few steps per request (validate, write, notify), so they live
-- here as functions in a private schema `hris`, which PostgREST does not
-- expose: only the API (through hris__api) can reach them.
--
--   · payment_* functions are SECURITY INVOKER: the same RLS policies and the
--     payment_paid_guard trigger as the Next.js app apply, unchanged.
--   · notify / notify_perm are SECURITY DEFINER because notifications have no
--     INSERT policy (the Next.js app writes them with the service role).
--
-- Errors are raised as the codes the UI already translates (apiErrorMessage),
-- e.g. 'self_approval', so both languages keep working.
--
-- Purely additive: nothing the Next.js app uses changes.
-- =============================================================================

create schema if not exists hris;
revoke all on schema hris from public;
grant usage on schema hris to authenticated;

-- ---- helpers ----------------------------------------------------------------

-- Display name of the caller: the same rule as the API's `me` operation.
create or replace function hris.my_name() returns text
language sql stable set search_path = '' as $$
  select coalesce(
    (select e.name from public.profiles p join public.employees e on e.id = p.employee_id where p.id = auth.uid()),
    initcap(regexp_replace(split_part(coalesce(nullif(auth.jwt() ->> 'email', ''), 'pengguna'), '@', 1), '[._-]+', ' ', 'g'))
  );
$$;

create or replace function hris.rupiah(v numeric) returns text
language sql immutable set search_path = '' as $$
  select 'Rp ' || replace(to_char(round(coalesce(v, 0)), 'FM999,999,999,999,990'), ',', '.');
$$;

-- "DD/MM/YYYY - description - vendor", as composeInvoiceLine() in the web app.
create or replace function hris.payment_line(r public.payment_requests) returns text
language sql stable set search_path = '' as $$
  select concat_ws(' - ', to_char(r.invoice_date, 'DD/MM/YYYY'), nullif(btrim(r.description), ''), nullif(btrim(r.vendor_name), ''));
$$;

-- The row as the web app's PaymentRequest type (camelCase).
create or replace function hris.payment_json(r public.payment_requests) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', r.id, 'employeeId', r.employee_id, 'department', r.department,
    'requesterName', r.requester_name, 'email', r.email, 'kind', r.kind, 'kindOther', r.kind_other,
    'invoiceDate', coalesce(r.invoice_date::text, ''), 'description', r.description,
    'vendorName', r.vendor_name, 'totalAmount', r.total_amount,
    'invoicePaths', to_jsonb(coalesce(r.invoice_paths, '{}')), 'approvalPath', coalesce(r.approval_path, ''),
    'dueDate', r.due_date, 'moreDetails', r.more_details, 'submittedAt', r.submitted_at,
    'flow', r.flow, 'revisionNote', r.revision_note,
    'paidAt', r.paid_at, 'paidBy', r.paid_by, 'paidNote', r.paid_note,
    'approvalStatus', r.approval_status,
    'opsApprover', r.ops_approver, 'opsApprovedAt', r.ops_approved_at,
    'financeApprover', r.finance_approver, 'financeApprovedAt', r.finance_approved_at,
    'rejectedBy', r.rejected_by, 'rejectedAt', r.rejected_at, 'rejectionReason', r.rejection_reason
  );
$$;

-- ---- notifications (in-app bell) --------------------------------------------

create or replace function hris.notify(p_ids uuid[], p_type text, p_tone text, p_title text, p_body text, p_href text)
returns void language sql security definer set search_path = '' as $$
  insert into public.notifications (employee_id, type, tone, title, body, href)
  select distinct id, p_type, p_tone, p_title, p_body, p_href
    from unnest(p_ids) as id
   where id is not null;
$$;

-- Everyone whose role grants `p_perm`, except `p_exclude` (the actor).
create or replace function hris.notify_perm(p_perm text, p_type text, p_title text, p_body text, p_href text, p_exclude uuid)
returns void language sql security definer set search_path = '' as $$
  select hris.notify(
    array(
      select distinct p.employee_id
        from public.profiles p
        join public.roles r on r.id = p.role_id
       where p_perm = any(r.permissions)
         and p.employee_id is not null
         and p.employee_id is distinct from p_exclude
    ),
    p_type, 'pending', p_title, p_body, p_href
  );
$$;

-- ---- payment requests -------------------------------------------------------

create or replace function hris.payment_list() returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(hris.payment_json(p) order by p.submitted_at desc), '[]'::jsonb)
    from public.payment_requests p;
$$;

-- Form rules shared by create and revise (validateBody() in the Next.js app).
create or replace function hris.payment_validate(p jsonb, p_employee uuid) returns void
language plpgsql stable set search_path = '' as $$
declare
  v_paths text[] := array(select x from jsonb_array_elements_text(coalesce(p -> 'invoicePaths', '[]')) x where x <> '');
  v_amount numeric;
  v_path text;
  v_re text := '^' || p_employee::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|jpeg|png|webp|heic|pdf)$';
begin
  if coalesce(p ->> 'flow', 'biasa') not in ('biasa', 'dinas') then raise exception 'invalid_input'; end if;
  if coalesce(p ->> 'department', '') not in (select unnest(enum_range(null::public.payment_dept_t))::text) then
    raise exception 'department_required';
  end if;
  if coalesce(p ->> 'kind', '') not in (select unnest(enum_range(null::public.payment_kind_t))::text) then
    raise exception 'invalid_kind';
  end if;
  if p ->> 'kind' = 'other' and btrim(coalesce(p ->> 'kindOther', '')) = '' then raise exception 'invalid_kind_other'; end if;
  if btrim(coalesce(p ->> 'description', '')) = '' then raise exception 'description_required'; end if;
  if coalesce(p ->> 'invoiceDate', '') !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'invoice_date_required'; end if;
  if btrim(coalesce(p ->> 'vendorName', '')) = '' then raise exception 'vendor_required'; end if;
  begin
    v_amount := (p ->> 'totalAmount')::numeric;
  exception when others then
    raise exception 'amount_required';
  end;
  if v_amount is null or v_amount <= 0 or v_amount > 10000000000 then raise exception 'amount_required'; end if;
  if coalesce(p ->> 'dueDate', '') <> '' and p ->> 'dueDate' !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'invalid_date'; end if;
  if cardinality(v_paths) = 0 then raise exception 'invoice_required'; end if;
  if cardinality(v_paths) > 10 then raise exception 'too_many_files'; end if;
  if coalesce(p ->> 'approvalPath', '') = '' then raise exception 'approval_required'; end if;
  foreach v_path in array v_paths || (p ->> 'approvalPath') loop
    if lower(v_path) !~ v_re then raise exception 'invalid_path'; end if;
  end loop;
end;
$$;

create or replace function hris.payment_create(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_emp uuid := public.my_employee_id();
  v_name text := hris.my_name();
  r public.payment_requests;
  v_line text;
begin
  if v_emp is null then raise exception 'no_employee'; end if;
  perform hris.payment_validate(p, v_emp);

  insert into public.payment_requests (
    employee_id, department, requester_name, email, kind, kind_other, invoice_date, description,
    vendor_name, total_amount, invoice_paths, approval_path, due_date, more_details, flow, approval_status
  ) values (
    v_emp, (p ->> 'department')::public.payment_dept_t, v_name, coalesce(auth.jwt() ->> 'email', ''),
    (p ->> 'kind')::public.payment_kind_t,
    case when p ->> 'kind' = 'other' then btrim(p ->> 'kindOther') end,
    (p ->> 'invoiceDate')::date, btrim(p ->> 'description'), btrim(p ->> 'vendorName'),
    round((p ->> 'totalAmount')::numeric),
    array(select x from jsonb_array_elements_text(p -> 'invoicePaths') x where x <> ''),
    p ->> 'approvalPath', nullif(p ->> 'dueDate', '')::date, nullif(btrim(coalesce(p ->> 'moreDetails', '')), ''),
    coalesce(p ->> 'flow', 'biasa')::public.payment_flow_t,
    -- Regular requests are final at once; business trips wait for Ops/GA first.
    case when p ->> 'flow' = 'dinas' then 'waiting_ops' else 'approved' end::public.payment_approval_t
  ) returning * into r;

  v_line := hris.payment_line(r) || ' · ' || hris.rupiah(r.total_amount);
  if r.flow = 'dinas' then
    perform hris.notify_perm('payment.approve_ops', 'payment', v_name || ' mengajukan reimburse dinas',
      v_line || ' · perlu persetujuan tahap 1 Anda', '/payment-requests', v_emp);
  else
    perform hris.notify_perm('payment.manage', 'payment', v_name || ' mengajukan pembayaran',
      v_line, '/payment-requests', v_emp);
  end if;
  return jsonb_build_object('ok', true, 'request', hris.payment_json(r));
end;
$$;

-- The requester fixes a rejected business-trip request and sends it again.
create or replace function hris.payment_revise(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_emp uuid := public.my_employee_id();
  v_name text := hris.my_name();
  prev public.payment_requests;
  r public.payment_requests;
begin
  select * into prev from public.payment_requests where id = (p ->> 'id')::uuid;
  if not found then raise exception 'not_found'; end if;
  if v_emp is null or prev.employee_id is distinct from v_emp then raise exception 'forbidden_or_failed'; end if;
  if prev.approval_status <> 'rejected' then raise exception 'already_decided'; end if;
  perform hris.payment_validate(p || jsonb_build_object('flow', prev.flow), v_emp);

  update public.payment_requests set
    department = (p ->> 'department')::public.payment_dept_t,
    kind = (p ->> 'kind')::public.payment_kind_t,
    kind_other = case when p ->> 'kind' = 'other' then btrim(p ->> 'kindOther') end,
    invoice_date = (p ->> 'invoiceDate')::date,
    description = btrim(p ->> 'description'),
    vendor_name = btrim(p ->> 'vendorName'),
    total_amount = round((p ->> 'totalAmount')::numeric),
    invoice_paths = array(select x from jsonb_array_elements_text(p -> 'invoicePaths') x where x <> ''),
    approval_path = p ->> 'approvalPath',
    due_date = nullif(p ->> 'dueDate', '')::date,
    more_details = nullif(btrim(coalesce(p ->> 'moreDetails', '')), ''),
    -- Back to step 1 from scratch; the reason that triggered this revision is kept.
    approval_status = 'waiting_ops',
    ops_approver = null, ops_approved_at = null,
    finance_approver = null, finance_approved_at = null,
    rejected_by = null, rejected_at = null, rejection_reason = null,
    revision_note = nullif(btrim(coalesce(prev.rejection_reason, '')), '')
  where id = prev.id
  returning * into r;
  if not found then raise exception 'forbidden_or_failed'; end if;

  perform hris.notify_perm('payment.approve_ops', 'payment', v_name || ' memperbaiki pengajuan reimburse dinas',
    hris.payment_line(r) || ' · ' || hris.rupiah(r.total_amount) || ' · perlu ditinjau ulang', '/payment-requests', v_emp);
  return jsonb_build_object('ok', true, 'request', hris.payment_json(r));
end;
$$;

-- Two-step approval of business-trip requests (Ops/GA, then Finance), four eyes.
create or replace function hris.payment_decide(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_emp uuid := public.my_employee_id();
  v_name text := hris.my_name();
  v_action text := p ->> 'action';
  v_reason text := btrim(coalesce(p ->> 'reason', ''));
  v_finance boolean := public.has_perm('payment.manage') or public.has_perm('employees.manage');
  v_ops boolean := public.has_perm('payment.approve_ops') or public.has_perm('payment.manage') or public.has_perm('employees.manage');
  cur public.payment_requests;
  r public.payment_requests;
  v_line text;
begin
  if v_action not in ('approve', 'reject') then raise exception 'invalid_input'; end if;
  if v_action = 'reject' and v_reason = '' then raise exception 'reason_required'; end if;
  select * into cur from public.payment_requests where id = (p ->> 'id')::uuid;
  if not found then raise exception 'not_found'; end if;
  if cur.flow <> 'dinas' then raise exception 'already_decided'; end if;
  if cur.employee_id is not distinct from v_emp then raise exception 'self_approval'; end if;

  if cur.approval_status = 'waiting_ops' then
    if not v_ops then raise exception 'forbidden_or_failed'; end if;
  elsif cur.approval_status = 'waiting_finance' then
    if not v_finance then raise exception 'forbidden_or_failed'; end if;
    if v_action = 'approve' and cur.ops_approver = v_name then raise exception 'distinct_approver'; end if;
  else
    raise exception 'already_decided';
  end if;

  update public.payment_requests set
    approval_status = case
      when v_action = 'reject' then 'rejected'
      when cur.approval_status = 'waiting_ops' then 'waiting_finance'
      else 'approved' end::public.payment_approval_t,
    ops_approver = case when v_action = 'approve' and cur.approval_status = 'waiting_ops' then v_name else ops_approver end,
    ops_approved_at = case when v_action = 'approve' and cur.approval_status = 'waiting_ops' then now() else ops_approved_at end,
    finance_approver = case when v_action = 'approve' and cur.approval_status = 'waiting_finance' then v_name else finance_approver end,
    finance_approved_at = case when v_action = 'approve' and cur.approval_status = 'waiting_finance' then now() else finance_approved_at end,
    rejected_by = case when v_action = 'reject' then v_name else rejected_by end,
    rejected_at = case when v_action = 'reject' then now() else rejected_at end,
    rejection_reason = case when v_action = 'reject' then v_reason else rejection_reason end
  where id = cur.id and approval_status = cur.approval_status -- a racing second decision loses
  returning * into r;
  if not found then raise exception 'forbidden_or_failed'; end if;

  v_line := hris.payment_line(r) || ' · ' || hris.rupiah(r.total_amount);
  if r.approval_status = 'waiting_finance' then
    perform hris.notify_perm('payment.manage', 'payment', 'Reimburse dinas menunggu persetujuan Finance',
      v_line || ' · lolos tahap 1 (' || v_name || ') · perlu keputusan Anda', '/payment-requests', v_emp);
    perform hris.notify(array[r.employee_id], 'payment', 'approved', 'Reimburse dinas lolos tahap 1',
      v_line || ' · disetujui ' || v_name || ' · menunggu Finance', '/payment-requests');
  elsif r.approval_status = 'approved' then
    perform hris.notify(array[r.employee_id], 'payment', 'paid', 'Reimburse dinas disetujui',
      v_line || ' · diproses ' || v_name, '/payment-requests');
  else
    perform hris.notify(array[r.employee_id], 'payment', 'rejected', 'Reimburse dinas ditolak',
      v_line || ' · oleh ' || v_name || ': "' || coalesce(r.rejection_reason, '') || '" · Buka untuk perbaiki & kirim ulang',
      '/payment-requests');
  end if;
  return jsonb_build_object('ok', true, 'request', hris.payment_json(r));
end;
$$;

-- Finance/HR marks a request paid ("via BLU PC", …) or takes the mark back.
create or replace function hris.payment_set_paid(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_emp uuid := public.my_employee_id();
  v_paid boolean := (p ->> 'paid')::boolean;
  v_note text := btrim(regexp_replace(coalesce(p ->> 'note', ''), '\s+', ' ', 'g'));
  cur public.payment_requests;
  r public.payment_requests;
begin
  if v_paid is null or length(v_note) > 80 then raise exception 'invalid_input'; end if;
  if not (public.has_perm('payment.manage') or public.has_perm('employees.manage')) then
    raise exception 'forbidden_or_failed';
  end if;
  select * into cur from public.payment_requests where id = (p ->> 'id')::uuid;
  if not found then raise exception 'not_found'; end if;
  if v_paid and not (cur.flow = 'biasa' or cur.approval_status = 'approved') then raise exception 'not_payable_yet'; end if;

  update public.payment_requests set
    paid_at = case when v_paid then now() end,
    paid_by = case when v_paid then hris.my_name() end,
    paid_note = case when v_paid then nullif(v_note, '') end
  where id = cur.id
  returning * into r;
  if not found then raise exception 'forbidden_or_failed'; end if;

  -- The requester hears that the money went out (not when the mark is taken back).
  if v_paid and cur.paid_at is null and r.employee_id is distinct from v_emp then
    perform hris.notify(array[r.employee_id], 'payment', 'paid', 'Pengajuan pembayaran sudah dibayar',
      hris.payment_line(r) || ' · ' || hris.rupiah(r.total_amount) || case when v_note <> '' then ' · via ' || v_note else '' end,
      '/payment-requests');
  end if;
  return jsonb_build_object('ok', true, 'request', hris.payment_json(r));
end;
$$;

-- ---- grants -----------------------------------------------------------------

revoke all on all functions in schema hris from public, anon;
grant execute on all functions in schema hris to authenticated;
