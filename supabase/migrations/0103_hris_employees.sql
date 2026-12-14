-- =============================================================================
-- 0103 · Karyawan, kontrak, foto KTP for the Rust API
-- -----------------------------------------------------------------------------
-- The Rust API serves /api/employees, /api/contracts, /api/contracts/doc and
-- /api/ktp/photo at the same addresses and with the same answers as the Next.js
-- route handlers, so the copied components (employees-view, contracts-card) are
-- used unchanged. A reply may carry `_status`, which the API turns into the
-- HTTP status and strips.
--
-- Everything runs as the caller (SECURITY INVOKER), so the RLS policies decide
-- exactly as they do for the Next.js app: employees are written by HR only
-- (is_hr()), contracts are managed by HR and read by HR or their owner.
--
-- The one exception is hris.employees_link_account: the Next.js app links a new
-- login account to its employee with the service-role client (profiles has no
-- insert policy). That function is SECURITY DEFINER and repeats the check the
-- Next.js flow implies (the caller could insert the employee: is_hr()), and
-- only links the auth user whose e-mail is the employee's e-mail.
--
-- Only functions: no table, policy or data change.
-- =============================================================================


-- ---- JavaScript value semantics used by the Next.js handlers ---------------

-- `Boolean(x)` of a JSON value: null, false, 0, "" are falsy.
create or replace function hris.employees_truthy(v jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select v is not null
     and v not in ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb);
$$;

-- `x || null` of a JSON value, as text.
create or replace function hris.employees_text(v jsonb) returns text
language sql immutable set search_path = '' as $$
  select case when hris.employees_truthy(v) then v #>> '{}' end;
$$;

-- `Number(x) || 0` of a JSON value.
create or replace function hris.employees_num(v jsonb) returns numeric
language sql immutable set search_path = '' as $$
  select case jsonb_typeof(v)
           when 'number' then (v #>> '{}')::numeric
           when 'boolean' then case when v = 'true'::jsonb then 1 else 0 end
           when 'string' then
             case when btrim(v #>> '{}') ~ '^[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?$'
                  then btrim(v #>> '{}')::numeric
                  else 0 end
           else 0
         end;
$$;

-- ---- Shapes of the Next.js mappers ------------------------------------------

-- mapEmployee() of src/lib/data.ts.
create or replace function hris.employees_row_json(e public.employees) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', e.id,
    'nik', e.nik,
    'name', e.name,
    'email', coalesce(e.email, ''),
    'phone', coalesce(e.phone, ''),
    'team', e.team,
    'position', coalesce(e.position, ''),
    'status', e.status,
    'joinDate', e.join_date,
    'endDate', e.end_date,
    'baseSalary', coalesce(e.base_salary, 0),
    'allowance', coalesce(e.allowance, 0),
    'religion', e.religion,
    'birthPlace', e.birth_place,
    'dateOfBirth', e.date_of_birth,
    'ktpAddress', e.ktp_address,
    'ktpNik', e.ktp_nik,
    'ktpPhotoPath', e.ktp_photo_path,
    'npwp', e.npwp,
    'bpjsKes', coalesce(e.bpjs_kes, false),
    'bpjsTk', coalesce(e.bpjs_tk, false),
    'bankName', coalesce(e.bank_name, ''),
    'bankAccount', coalesce(e.bank_account, ''),
    'location', e.location,
    'workStart', coalesce(to_char(e.work_start, 'HH24:MI'), '08:00'),
    'workEnd', coalesce(to_char(e.work_end, 'HH24:MI'), '17:00'),
    'workDays', coalesce(to_jsonb(e.work_days), '[1,2,3,4,5]'::jsonb),
    'scheduleTemplateId', e.schedule_template_id,
    'scheduleSet', coalesce(e.schedule_set, true),
    'managerId', e.manager_id,
    'contractType', coalesce(e.contract_type, 'pkwt'),
    'hourlyRate', coalesce(e.hourly_rate, 0)
  );
$$;

-- mapContract() of src/lib/data.ts.
create or replace function hris.contracts_row_json(c public.employee_contracts) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', c.id,
    'employeeId', c.employee_id,
    'type', c.type,
    'startDate', c.start_date,
    'endDate', c.end_date,
    'status', c.status,
    'note', c.note,
    'docPath', c.doc_path
  );
$$;

-- ---- Employees ---------------------------------------------------------------

-- toRow() of src/app/api/employees/route.ts: the columns a camelCase payload sets
-- (only the keys present), as a jsonb row for jsonb_populate_record.
create or replace function hris.employees_row(p jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare
  r jsonb := '{}'::jsonb;
  hhmm constant text := '^([01][0-9]|2[0-3]):([0-5][0-9])$';
begin
  if p ? 'name' then r := r || jsonb_build_object('name', p -> 'name'); end if;
  if p ? 'team' then
    r := r || jsonb_build_object(
      'team', p -> 'team',
      'location', case p ->> 'team'
                    when 'factory' then 'Factory · Bali'
                    when 'farm' then 'Farm · Bali'
                    when 'office' then 'Office · Bali'
                    else 'Office · Bali'
                  end);
  end if;
  if p ? 'position' then r := r || jsonb_build_object('position', coalesce(hris.employees_text(p -> 'position'), 'Staff')); end if;
  if p ? 'email' then r := r || jsonb_build_object('email', hris.employees_text(p -> 'email')); end if;
  if p ? 'phone' then r := r || jsonb_build_object('phone', hris.employees_text(p -> 'phone')); end if;
  if p ? 'baseSalary' then r := r || jsonb_build_object('base_salary', hris.employees_num(p -> 'baseSalary')); end if;
  if p ? 'allowance' then r := r || jsonb_build_object('allowance', hris.employees_num(p -> 'allowance')); end if;
  if p ? 'religion' then r := r || jsonb_build_object('religion', hris.employees_text(p -> 'religion')); end if;
  if p ? 'birthPlace' then r := r || jsonb_build_object('birth_place', hris.employees_text(p -> 'birthPlace')); end if;
  if p ? 'dateOfBirth' then r := r || jsonb_build_object('date_of_birth', hris.employees_text(p -> 'dateOfBirth')); end if;
  if p ? 'ktpAddress' then r := r || jsonb_build_object('ktp_address', hris.employees_text(p -> 'ktpAddress')); end if;
  if p ? 'ktpNik' then r := r || jsonb_build_object('ktp_nik', hris.employees_text(p -> 'ktpNik')); end if;
  if p ? 'npwp' then r := r || jsonb_build_object('npwp', hris.employees_text(p -> 'npwp')); end if;
  if p ? 'bankName' then r := r || jsonb_build_object('bank_name', hris.employees_text(p -> 'bankName')); end if;
  if p ? 'bankAccount' then r := r || jsonb_build_object('bank_account', hris.employees_text(p -> 'bankAccount')); end if;
  if jsonb_typeof(p -> 'workStart') = 'string' and p ->> 'workStart' ~ hhmm then
    r := r || jsonb_build_object('work_start', p -> 'workStart');
  end if;
  if jsonb_typeof(p -> 'workEnd') = 'string' and p ->> 'workEnd' ~ hhmm then
    r := r || jsonb_build_object('work_end', p -> 'workEnd');
  end if;
  if p ? 'status' then r := r || jsonb_build_object('status', p -> 'status'); end if;
  if p ? 'managerId' then r := r || jsonb_build_object('manager_id', hris.employees_text(p -> 'managerId')); end if;
  if jsonb_typeof(p -> 'contractType') = 'string' and p ->> 'contractType' in ('pkwt', 'pkwtt', 'parttime') then
    r := r || jsonb_build_object('contract_type', p -> 'contractType');
  end if;
  if p ? 'hourlyRate' then r := r || jsonb_build_object('hourly_rate', hris.employees_num(p -> 'hourlyRate')); end if;
  return r;
end $$;

-- emailTaken(): the e-mail is already used by another employee (case-insensitive).
create or replace function hris.employees_email_taken(p_email text, p_exclude text) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select 1 from public.employees e
     where lower(e.email) = lower(btrim(p_email))
       and (p_exclude is null or e.id::text <> p_exclude)
  );
$$;

-- The Employees page: employees, contracts, roles and each employee's role.
create or replace function hris.employees_page() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'employees', coalesce((select jsonb_agg(hris.employees_row_json(e) order by e.id) from public.employees e), '[]'::jsonb),
    'contracts', coalesce((select jsonb_agg(hris.contracts_row_json(c) order by c.id) from public.employee_contracts c), '[]'::jsonb),
    -- The Next.js page listed the seed roles of src/lib/rbac.ts; the roles table mirrors
    -- them (and holds the roles added since), kept in the seed's order.
    'roles', coalesce((
      select jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name, 'color', r.color)
                       order by coalesce(array_position(array[
                         'role-admin', 'role-hr', 'role-manager', 'role-employee', 'role-inventory', 'role-ops',
                         'role-receipt', 'role-manager-receipt', 'role-finance-lead', 'role-finance',
                         'role-hr-no-salary', 'role-hr-ops', 'role-payroll'], r.id), 1000), r.created_at, r.id)
        from public.roles r), '[]'::jsonb),
    -- getSystemUsers(): a linked account always has at least the "Karyawan" role.
    'roleByEmployee', coalesce((
      select jsonb_object_agg(p.employee_id, coalesce(p.role_id, 'role-employee'))
        from public.profiles p
        join public.employees e on e.id = p.employee_id), '{}'::jsonb)
  );
$$;

-- POST /api/employees (without the KTP upload and the login account, done by the API).
create or replace function hris.employees_create(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_team text := p ->> 'team';
  v_prefix text;
  v_seq int;
  v_row jsonb;
  v_cols text;
  v_emp public.employees;
begin
  if not hris.employees_truthy(p -> 'name') or not hris.employees_truthy(p -> 'team') then
    return jsonb_build_object('_status', 400, 'error', 'name_and_team_required');
  end if;
  if auth.uid() is null then
    return jsonb_build_object('_status', 401, 'error', 'unauthorized');
  end if;

  -- One e-mail, one employee.
  if btrim(coalesce(p ->> 'email', '')) <> '' and hris.employees_email_taken(p ->> 'email', null) then
    return jsonb_build_object('_status', 409, 'error', 'email_exists');
  end if;

  -- Next NIK within the team: TRL-<prefix><seq>, seq = last two characters.
  v_prefix := case v_team when 'factory' then '01' when 'farm' then '02' when 'office' then '04' else '04' end;
  select coalesce(max(substring(right(e.nik, 2) from '^[0-9]+')::int), 0) + 1
    into v_seq
    from public.employees e
   where e.nik like 'TRL-' || v_prefix || '%';

  v_row := jsonb_build_object(
    'nik', 'TRL-' || v_prefix || lpad(v_seq::text, 2, '0'),
    'status', 'active',
    'join_date', hris.wita(now())::date,
    'bpjs_kes', true,
    'bpjs_tk', true
  ) || hris.employees_row(p);

  select string_agg(format('%I', k), ', ') into v_cols from jsonb_object_keys(v_row) as k;
  begin
    execute format(
      'insert into public.employees (%1$s) select %1$s from jsonb_populate_record(null::public.employees, $1) returning *',
      v_cols)
      into v_emp
      using v_row;
  exception
    -- unique lower(email) index: a race with another request.
    when unique_violation then
      return jsonb_build_object('_status', 409, 'error', 'email_exists');
    when others then
      return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  if v_emp.id is null then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;
  return jsonb_build_object('ok', true, 'employee', hris.employees_row_json(v_emp));
end $$;

-- PATCH /api/employees. `_ktpPhotoPath` is set by the API after it stored the scan
-- (the API strips it from what the browser sends).
create or replace function hris.employees_update(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_id text := p ->> 'id';
  v_row jsonb;
  v_cols text;
  v_emp public.employees;
begin
  if not hris.employees_truthy(p -> 'id') then
    return jsonb_build_object('_status', 400, 'error', 'id_required');
  end if;
  if auth.uid() is null then
    return jsonb_build_object('_status', 401, 'error', 'unauthorized');
  end if;

  if btrim(coalesce(p ->> 'email', '')) <> '' and hris.employees_email_taken(p ->> 'email', v_id) then
    return jsonb_build_object('_status', 409, 'error', 'email_exists');
  end if;

  v_row := hris.employees_row(p);
  if hris.employees_truthy(p -> '_ktpPhotoPath') then
    v_row := v_row || jsonb_build_object('ktp_photo_path', p -> '_ktpPhotoPath');
  end if;
  if v_row = '{}'::jsonb then
    return jsonb_build_object('_status', 400, 'error', 'nothing_to_update');
  end if;

  select string_agg(format('%I', k), ', ') into v_cols from jsonb_object_keys(v_row) as k;
  begin
    execute format(
      'update public.employees set (%1$s) = (select %1$s from jsonb_populate_record(null::public.employees, $1)) '
      'where id = $2::uuid returning *',
      v_cols)
      into v_emp
      using v_row, v_id;
  exception
    when unique_violation then
      return jsonb_build_object('_status', 409, 'error', 'email_exists');
    when others then
      return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  -- RLS filters non-HR writes to 0 rows: forbidden.
  if v_emp.id is null then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;
  return jsonb_build_object('ok', true, 'employee', hris.employees_row_json(v_emp));
end $$;

-- ensureAccount() of the Next.js app, the profile part: links the login account of
-- the employee's e-mail with the default "Karyawan" role. The API creates the account
-- (Auth Admin API) and passes its id; without an id (the e-mail already had an account)
-- the account is looked up by e-mail, as findUserByEmail() did.
-- SECURITY DEFINER because profiles has no insert policy (Next used the service role);
-- the caller must be HR (who alone can create the employee) and only the account whose
-- e-mail is the employee's e-mail is linked.
create or replace function hris.employees_link_account(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_mail text;
  v_user uuid;
begin
  if not public.is_hr() then
    return jsonb_build_object('ok', false);
  end if;
  select lower(btrim(e.email)) into v_mail
    from public.employees e
   where e.id::text = p ->> 'employeeId';
  if coalesce(v_mail, '') = '' then
    return jsonb_build_object('ok', false);
  end if;
  select u.id into v_user
    from auth.users u
   where lower(u.email) = v_mail
     and (not hris.employees_truthy(p -> 'userId') or u.id::text = p ->> 'userId')
   limit 1;
  if v_user is null then
    return jsonb_build_object('ok', false);
  end if;
  insert into public.profiles (id, employee_id, role_id, role)
  values (v_user, (p ->> 'employeeId')::uuid, 'role-employee', 'employee')
  on conflict (id) do update
    set employee_id = excluded.employee_id, role_id = excluded.role_id, role = excluded.role;
  return jsonb_build_object('ok', true);
end $$;

-- ---- Contracts ---------------------------------------------------------------

-- isValidUploadedPath(): `<employeeId>/<uuid>.<pdf|jpg|jpeg|png|webp>`.
create or replace function hris.contracts_valid_path(p_path text, p_employee text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(
    p_path ~* '^[^/]+/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|jpg|jpeg|png|webp)$'
      and split_part(p_path, '/', 1) = p_employee,
    false);
$$;

-- `body.note?.trim() || null`.
create or replace function hris.contracts_note(v jsonb) returns text
language sql immutable set search_path = '' as $$
  select nullif(regexp_replace(v #>> '{}', '^\s+|\s+$', '', 'g'), '')
   where jsonb_typeof(v) = 'string';
$$;

-- POST /api/contracts. A `docFile` was stored by the API, which passes its `docPath`.
create or replace function hris.contracts_create(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  iso constant text := '^[0-9]{4}-[0-9]{2}-[0-9]{2}$';
  v_doc text;
  v_c public.employee_contracts;
begin
  if not hris.employees_truthy(p -> 'employeeId') then
    return jsonb_build_object('_status', 400, 'error', 'employee_required');
  end if;
  if jsonb_typeof(p -> 'type') is distinct from 'string'
     or p ->> 'type' not in ('probation', 'pkwt', 'pkwtt', 'magang', 'harian', 'parttime') then
    return jsonb_build_object('_status', 400, 'error', 'invalid_type');
  end if;
  if not hris.employees_truthy(p -> 'startDate') or coalesce(p #>> '{startDate}', '') !~ iso then
    return jsonb_build_object('_status', 400, 'error', 'invalid_date');
  end if;
  if hris.employees_truthy(p -> 'endDate') and coalesce(p #>> '{endDate}', '') !~ iso then
    return jsonb_build_object('_status', 400, 'error', 'invalid_date');
  end if;
  if auth.uid() is null then
    return jsonb_build_object('_status', 401, 'error', 'unauthorized');
  end if;

  if hris.employees_truthy(p -> 'docPath') then
    if not hris.contracts_valid_path(p ->> 'docPath', p ->> 'employeeId') then
      return jsonb_build_object('_status', 400, 'error', 'invalid_path');
    end if;
    v_doc := p ->> 'docPath';
  end if;

  begin
    insert into public.employee_contracts (employee_id, type, start_date, end_date, status, note, doc_path)
    values (
      (p ->> 'employeeId')::uuid,
      p ->> 'type',
      (p ->> 'startDate')::date,
      hris.employees_text(p -> 'endDate')::date,
      case when p ->> 'status' = 'ended' then 'ended' else 'active' end,
      hris.contracts_note(p -> 'note'),
      v_doc)
    returning * into v_c;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  return jsonb_build_object('ok', true, 'contract', hris.contracts_row_json(v_c));
end $$;

-- The employee a contract belongs to (its documents live in that folder).
create or replace function hris.contracts_owner(p jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_emp uuid;
begin
  begin
    select c.employee_id into v_emp from public.employee_contracts c where c.id = (p ->> 'id')::uuid;
  exception when others then
    v_emp := null;
  end;
  if v_emp is null then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;
  return jsonb_build_object('employeeId', v_emp);
end $$;

-- PATCH /api/contracts. A `docFile` was stored by the API, which passes its `docPath`.
create or replace function hris.contracts_update(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  iso constant text := '^[0-9]{4}-[0-9]{2}-[0-9]{2}$';
  v_owner jsonb;
  v_set_doc boolean := false;
  v_c public.employee_contracts;
begin
  if not hris.employees_truthy(p -> 'id') then
    return jsonb_build_object('_status', 400, 'error', 'id_required');
  end if;
  if p ? 'type' and (jsonb_typeof(p -> 'type') is distinct from 'string'
     or p ->> 'type' not in ('probation', 'pkwt', 'pkwtt', 'magang', 'harian', 'parttime')) then
    return jsonb_build_object('_status', 400, 'error', 'invalid_type');
  end if;
  if p ? 'startDate' and coalesce(p #>> '{startDate}', 'null') !~ iso then
    return jsonb_build_object('_status', 400, 'error', 'invalid_date');
  end if;
  if hris.employees_truthy(p -> 'endDate') and coalesce(p #>> '{endDate}', '') !~ iso then
    return jsonb_build_object('_status', 400, 'error', 'invalid_date');
  end if;
  if auth.uid() is null then
    return jsonb_build_object('_status', 401, 'error', 'unauthorized');
  end if;

  if hris.employees_truthy(p -> 'docPath') then
    -- The storage path is keyed by employee; take it from the existing row.
    v_owner := hris.contracts_owner(p);
    if v_owner ? '_status' then
      return v_owner;
    end if;
    if not hris.contracts_valid_path(p ->> 'docPath', v_owner ->> 'employeeId') then
      return jsonb_build_object('_status', 400, 'error', 'invalid_path');
    end if;
    v_set_doc := true;
  end if;

  if not (p ? 'type' or p ? 'startDate' or p ? 'endDate' or p ? 'status' or p ? 'note' or v_set_doc) then
    return jsonb_build_object('_status', 400, 'error', 'nothing_to_update');
  end if;

  begin
    update public.employee_contracts c
       set type = case when p ? 'type' then p ->> 'type' else c.type end,
           start_date = case when p ? 'startDate' then (p ->> 'startDate')::date else c.start_date end,
           end_date = case when p ? 'endDate' then hris.employees_text(p -> 'endDate')::date else c.end_date end,
           status = case when p ? 'status' then case when p ->> 'status' = 'ended' then 'ended' else 'active' end
                         else c.status end,
           note = case when p ? 'note' then hris.contracts_note(p -> 'note') else c.note end,
           doc_path = case when v_set_doc then p ->> 'docPath' else c.doc_path end
     where c.id = (p ->> 'id')::uuid
    returning * into v_c;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  -- RLS filters non-HR writes to 0 rows: forbidden.
  if v_c.id is null then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;
  return jsonb_build_object('ok', true, 'contract', hris.contracts_row_json(v_c));
end $$;

-- DELETE /api/contracts.
create or replace function hris.contracts_delete(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_id uuid;
begin
  if not hris.employees_truthy(p -> 'id') then
    return jsonb_build_object('_status', 400, 'error', 'id_required');
  end if;
  if auth.uid() is null then
    return jsonb_build_object('_status', 401, 'error', 'unauthorized');
  end if;
  begin
    delete from public.employee_contracts c where c.id = (p ->> 'id')::uuid returning c.id into v_id;
  exception when others then
    v_id := null;
  end;
  if v_id is null then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- ---- Grants ------------------------------------------------------------------

revoke all on function hris.employees_truthy(jsonb) from public, anon;
revoke all on function hris.employees_text(jsonb) from public, anon;
revoke all on function hris.employees_num(jsonb) from public, anon;
revoke all on function hris.employees_row_json(public.employees) from public, anon;
revoke all on function hris.contracts_row_json(public.employee_contracts) from public, anon;
revoke all on function hris.employees_row(jsonb) from public, anon;
revoke all on function hris.employees_email_taken(text, text) from public, anon;
revoke all on function hris.employees_page() from public, anon;
revoke all on function hris.employees_create(jsonb) from public, anon;
revoke all on function hris.employees_update(jsonb) from public, anon;
revoke all on function hris.employees_link_account(jsonb) from public, anon;
revoke all on function hris.contracts_valid_path(text, text) from public, anon;
revoke all on function hris.contracts_note(jsonb) from public, anon;
revoke all on function hris.contracts_create(jsonb) from public, anon;
revoke all on function hris.contracts_owner(jsonb) from public, anon;
revoke all on function hris.contracts_update(jsonb) from public, anon;
revoke all on function hris.contracts_delete(jsonb) from public, anon;

grant execute on function hris.employees_truthy(jsonb) to authenticated;
grant execute on function hris.employees_text(jsonb) to authenticated;
grant execute on function hris.employees_num(jsonb) to authenticated;
grant execute on function hris.employees_row_json(public.employees) to authenticated;
grant execute on function hris.contracts_row_json(public.employee_contracts) to authenticated;
grant execute on function hris.employees_row(jsonb) to authenticated;
grant execute on function hris.employees_email_taken(text, text) to authenticated;
grant execute on function hris.employees_page() to authenticated;
grant execute on function hris.employees_create(jsonb) to authenticated;
grant execute on function hris.employees_update(jsonb) to authenticated;
grant execute on function hris.employees_link_account(jsonb) to authenticated;
grant execute on function hris.contracts_valid_path(text, text) to authenticated;
grant execute on function hris.contracts_note(jsonb) to authenticated;
grant execute on function hris.contracts_create(jsonb) to authenticated;
grant execute on function hris.contracts_owner(jsonb) to authenticated;
grant execute on function hris.contracts_update(jsonb) to authenticated;
grant execute on function hris.contracts_delete(jsonb) to authenticated;
