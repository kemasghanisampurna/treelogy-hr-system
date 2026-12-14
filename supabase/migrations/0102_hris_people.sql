-- =============================================================================
-- 0102 · Profile, notifications, org structure, roles & access, super admin
-- -----------------------------------------------------------------------------
-- The Rust API serves these pages and their route handlers at the Next.js
-- addresses, with the same bodies and answers:
--
--   PATCH /api/notifications   mark all of the caller's notifications read
--   PATCH /api/users           assign a role to an employee's account
--   PATCH /api/super-admin     grant / revoke super-admin access
--
-- Each route and each page is one function here. A reply may carry `_status`,
-- which the API turns into the HTTP status and strips. Only functions, grants
-- and comments: no schema change (see 0102z_schema_profile_role_guard.sql for
-- the one that is proposed and NOT applied).
--
-- Differences from the Next.js app, on purpose:
-- * Org structure and the profile's manager card no longer ship salaries, bank
--   accounts and KTP data of other employees to the browser (the components
--   never showed them; the Next.js page sent every column of everyone).
-- * PATCH /api/users requires `access.users` explicitly. In the Next.js app the
--   RLS policy "assign roles" also lets anyone update their OWN profile, so an
--   employee could give themselves any role through that route.
-- =============================================================================

create schema if not exists hris;

-- ---- helpers ----------------------------------------------------------------

-- Whether the caller is a super admin: the root e-mail or a flagged profile.
-- Same rule as public.is_super_admin(), which cannot be called from here: it
-- has no search_path of its own and names `profiles` unqualified.
create or replace function hris.people_is_super_admin() returns boolean
language sql stable set search_path = '' as $$
  select coalesce((select p.is_super_admin from public.profiles p where p.id = auth.uid()), false)
      or coalesce(lower(auth.jwt() ->> 'email') = 'kemasghani123@gmail.com', false)
$$;

-- One employee as mapEmployee() of the Next.js app builds it. With p_private
-- false, the fields only the person and HR should see (pay, bank, KTP, tax,
-- birth data, religion) are blanked: for directory-style screens.
create or replace function hris.people_employee_json(e public.employees, p_private boolean) returns jsonb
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
    'baseSalary', case when p_private then coalesce(e.base_salary, 0) else 0 end,
    'allowance', case when p_private then coalesce(e.allowance, 0) else 0 end,
    'religion', case when p_private then e.religion end,
    'birthPlace', case when p_private then e.birth_place end,
    'dateOfBirth', case when p_private then e.date_of_birth end,
    'ktpAddress', case when p_private then e.ktp_address end,
    'ktpNik', case when p_private then e.ktp_nik end,
    'ktpPhotoPath', case when p_private then e.ktp_photo_path end,
    'npwp', case when p_private then e.npwp end,
    'bpjsKes', coalesce(e.bpjs_kes, false),
    'bpjsTk', coalesce(e.bpjs_tk, false),
    'bankName', case when p_private then coalesce(e.bank_name, '') else '' end,
    'bankAccount', case when p_private then coalesce(e.bank_account, '') else '' end,
    'location', e.location,
    'workStart', coalesce(left(e.work_start::text, 5), '08:00'),
    'workEnd', coalesce(left(e.work_end::text, 5), '17:00'),
    'workDays', to_jsonb(coalesce(e.work_days, array[1,2,3,4,5])),
    'scheduleTemplateId', e.schedule_template_id,
    'scheduleSet', coalesce(e.schedule_set, true),
    'managerId', e.manager_id,
    'contractType', coalesce(e.contract_type, 'pkwt'),
    'hourlyRate', case when p_private then coalesce(e.hourly_rate, 0) else 0 end
  )
$$;

-- ---- profile ----------------------------------------------------------------

-- The profile page: the caller's own employee record, their direct manager,
-- their contracts (newest first) and the headline contract status, as
-- ProfilePage() of the Next.js app computes it.
create or replace function hris.profile_page() returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_emp public.employees;
  v_mgr public.employees;
  v_contracts jsonb := '[]'::jsonb;
  v_active public.employee_contracts;
  v_type text;
  v_end date;
begin
  select * into v_emp from public.employees where id = public.my_employee_id();
  if v_emp.id is null then
    return jsonb_build_object('emp', null, 'manager', null, 'contracts', '[]'::jsonb, 'contractType', null,
                              'contractEndDate', null, 'contractEndsInDays', null);
  end if;
  if v_emp.manager_id is not null then
    select * into v_mgr from public.employees where id = v_emp.manager_id;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', c.id, 'employeeId', c.employee_id, 'type', c.type, 'startDate', c.start_date,
           'endDate', c.end_date, 'status', c.status, 'note', c.note, 'docPath', c.doc_path)
           order by c.start_date desc), '[]'::jsonb)
    into v_contracts
    from public.employee_contracts c where c.employee_id = v_emp.id;

  -- The active contract, else the newest one.
  select * into v_active from public.employee_contracts c
   where c.employee_id = v_emp.id
   order by (c.status = 'active') desc, c.start_date desc limit 1;

  -- mapEmployee() defaults contract_type to "pkwt", so the employee's own field always wins.
  v_type := coalesce(v_emp.contract_type, 'pkwt');
  v_end := case when v_active.status = 'active' then v_active.end_date end;

  return jsonb_build_object(
    'emp', hris.people_employee_json(v_emp, true),
    'manager', case when v_mgr.id is not null then hris.people_employee_json(v_mgr, false) end,
    'contracts', v_contracts,
    'contractType', v_type,
    'contractEndDate', v_end,
    'contractEndsInDays', case when v_end is not null then v_end - hris.wita(now())::date end
  );
end;
$$;

-- ---- notifications ----------------------------------------------------------

-- The caller's notifications (RLS: their own employee), newest first, at most 100.
create or replace function hris.notifications_page() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('items', coalesce(jsonb_agg(jsonb_build_object(
      'id', n.id, 'employeeId', n.employee_id, 'type', n.type, 'tone', coalesce(n.tone, 'pending'),
      'title', n.title, 'body', coalesce(n.body, ''), 'href', coalesce(n.href, ''),
      'read', coalesce(n.read, false), 'createdAt', n.created_at) order by n.created_at desc), '[]'::jsonb))
    from (select * from public.notifications order by created_at desc limit 100) n
$$;

-- PATCH /api/notifications: mark everything of the caller's read (RLS scopes the update).
create or replace function hris.notifications_mark_read() returns jsonb
language plpgsql set search_path = '' as $$
begin
  update public.notifications set read = true where read = false;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---- org structure ----------------------------------------------------------

-- Active employees for the org chart, without private fields (see the header).
create or replace function hris.org_page() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('employees', coalesce(jsonb_agg(hris.people_employee_json(e, false) order by e.id), '[]'::jsonb))
    from public.employees e where e.status = 'active'
$$;

-- ---- roles & access ---------------------------------------------------------

-- The users tab of Peran & Akses: employees with a login account and their
-- role, as getSystemUsers() builds it (profiles are visible to HR by RLS).
-- Roles themselves are the static catalog of the web app, as in Next.js.
create or replace function hris.access_page() returns jsonb
language plpgsql stable set search_path = '' as $$
begin
  if not (public.has_perm('access.roles') or hris.people_is_super_admin()) then
    return jsonb_build_object('_status', 403, 'error', 'forbidden');
  end if;
  return jsonb_build_object(
    'users', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', 'u-' || e.id, 'employeeId', e.id, 'email', coalesce(e.email, ''),
               'roleId', a.role_id,
               'status', case when e.status = 'inactive' then 'suspended' else 'active' end,
               'lastActive', '') order by e.id)
        from public.employees e
        join (select distinct on (p.employee_id) p.employee_id, coalesce(p.role_id, 'role-employee') as role_id
                from public.profiles p where p.employee_id is not null
               order by p.employee_id, p.created_at) a on a.employee_id = e.id), '[]'::jsonb),
    'employees', coalesce((
      select jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name, 'position', coalesce(e.position, ''), 'team', e.team)
                       order by e.id)
        from public.employees e), '[]'::jsonb)
  );
end;
$$;

-- PATCH /api/users: { employeeId, roleId }. Keeps the legacy `role` enum in
-- step for the four built-in roles, so is_hr() and RLS stay correct.
create or replace function hris.users_assign_role(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_emp text := nullif(p ->> 'employeeId', '');
  v_role text := nullif(p ->> 'roleId', '');
  v_enum text;
  v_row record;
begin
  if v_emp is null or v_role is null then
    return jsonb_build_object('_status', 400, 'error', 'employee_and_role_required');
  end if;
  if not exists (select 1 from public.roles where id = v_role) then
    return jsonb_build_object('_status', 400, 'error', 'unknown_role');
  end if;
  -- Explicit: the RLS policy alone would also let a user change their own role.
  if not (public.has_perm('access.users') or hris.people_is_super_admin()) then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;
  if v_emp !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return jsonb_build_object('_status', 404, 'error', 'no_account');
  end if;
  v_enum := case v_role when 'role-admin' then 'admin' when 'role-hr' then 'hr'
                        when 'role-manager' then 'manager' when 'role-employee' then 'employee' end;

  begin
    update public.profiles
       set role_id = v_role,
           role = coalesce(v_enum::public.role_t, role)
     where employee_id = v_emp::uuid
    returning employee_id, role_id into v_row;
  exception when others then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  -- No matching profile: this employee has no login account yet.
  if v_row.employee_id is null then
    return jsonb_build_object('_status', 404, 'error', 'no_account');
  end if;
  return jsonb_build_object('ok', true, 'employeeId', v_row.employee_id, 'roleId', v_row.role_id);
end;
$$;

-- ---- super admin ------------------------------------------------------------

-- Every login account with its super-admin flag (getSuperAdminAccounts()).
-- DEFINER: reads auth e-mails and every profile, as the service-role client
-- did; only for super admins (root e-mail or flagged profile).
create or replace function hris.super_admin_page() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not hris.people_is_super_admin() then
    return jsonb_build_object('_status', 403, 'error', 'forbidden');
  end if;
  return jsonb_build_object('accounts', coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', x.id, 'employeeId', x.employee_id, 'name', x.name, 'email', x.email,
             'isSuperAdmin', x.is_super_admin, 'isRoot', x.email = 'kemasghani123@gmail.com')
             order by x.is_super_admin desc, lower(x.name), x.name)
      from (select p.id, p.employee_id, coalesce(p.is_super_admin, false) as is_super_admin,
                   lower(coalesce(u.email, '')) as email,
                   coalesce(e.name, nullif(lower(coalesce(u.email, '')), ''), '—') as name
              from public.profiles p
              left join auth.users u on u.id = p.id
              left join public.employees e on e.id = p.employee_id) x), '[]'::jsonb));
end;
$$;

-- PATCH /api/super-admin: { id, value }. DEFINER (the Next.js route used the
-- service-role client) behind the same super-admin check.
create or replace function hris.super_admin_set(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id text := nullif(p ->> 'id', '');
  v_value boolean;
  v_email text;
begin
  if v_id is null or jsonb_typeof(p -> 'value') is distinct from 'boolean' then
    return jsonb_build_object('_status', 400, 'error', 'invalid_input');
  end if;
  v_value := (p ->> 'value')::boolean;
  if not hris.people_is_super_admin() then
    return jsonb_build_object('_status', 403, 'error', 'forbidden');
  end if;
  if v_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or not exists (select 1 from public.profiles where id = v_id::uuid) then
    return jsonb_build_object('_status', 404, 'error', 'not_found');
  end if;
  -- The fixed root can never be revoked.
  select lower(coalesce(email, '')) into v_email from auth.users where id = v_id::uuid;
  if v_email = 'kemasghani123@gmail.com' and not v_value then
    return jsonb_build_object('_status', 400, 'error', 'root_locked');
  end if;
  -- The profiles trigger guard_super_admin() calls is_super_admin() unqualified and
  -- has no search_path of its own, so it needs `public` on the path; set_config
  -- here is undone when this function returns (it has its own SET clause).
  perform set_config('search_path', 'public', true);
  update public.profiles set is_super_admin = v_value where id = v_id::uuid;
  return jsonb_build_object('ok', true, 'id', v_id, 'isSuperAdmin', v_value);
end;
$$;

revoke all on function hris.people_is_super_admin() from public, anon;
revoke all on function hris.people_employee_json(public.employees, boolean) from public, anon;
revoke all on function hris.profile_page() from public, anon;
revoke all on function hris.notifications_page() from public, anon;
revoke all on function hris.notifications_mark_read() from public, anon;
revoke all on function hris.org_page() from public, anon;
revoke all on function hris.access_page() from public, anon;
revoke all on function hris.users_assign_role(jsonb) from public, anon;
revoke all on function hris.super_admin_page() from public, anon;
revoke all on function hris.super_admin_set(jsonb) from public, anon;
grant execute on function hris.people_is_super_admin() to authenticated;
grant execute on function hris.people_employee_json(public.employees, boolean) to authenticated;
grant execute on function hris.profile_page() to authenticated;
grant execute on function hris.notifications_page() to authenticated;
grant execute on function hris.notifications_mark_read() to authenticated;
grant execute on function hris.org_page() to authenticated;
grant execute on function hris.access_page() to authenticated;
grant execute on function hris.users_assign_role(jsonb) to authenticated;
grant execute on function hris.super_admin_page() to authenticated;
grant execute on function hris.super_admin_set(jsonb) to authenticated;
