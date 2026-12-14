-- =============================================================================
-- 0104 · Payroll and KPI for the Rust API
-- -----------------------------------------------------------------------------
-- Functions only (no schema change). The Rust API serves /api/payroll at the
-- same address, with the same bodies, status codes and error codes as the
-- Next.js route handler, and the /payroll, /payroll/{period}/{employeeId} and
-- /kpi pages read their data through one operation each.
--
-- Payslips are not stored anywhere: like the Next.js app (buildPayslip() in
-- src/lib/data.ts) they are computed from attendance, approved overtime and
-- approved unpaid leave every time a page is opened. hris.payslip_calc() is a
-- line-by-line port of buildPayslip(). It computes in float8 (IEEE double, the
-- JavaScript number) and rounds with floor(x + 0.5), which is Math.round() for
-- the non-negative amounts involved; round(float8) would round half to even and
-- round(numeric) would compute exactly, and either could differ from the web
-- app by one rupiah.
--
-- Every function is SECURITY INVOKER: the Next.js app reads and writes with the
-- user's own client, so row level security decides here as it did there.
-- =============================================================================

create schema if not exists hris;

-- ---- helpers ----------------------------------------------------------------

-- can() of the Next.js app: the permission, or a super admin (flagged profile
-- or the root e-mail, as the `me` operation reports).
create or replace function hris.payroll_can(p_perm text) returns boolean
language sql stable set search_path = '' as $$
  select public.has_perm(p_perm)
      or lower(coalesce(auth.jwt() ->> 'email', '')) = 'kemasghani123@gmail.com'
$$;

-- mapRun() of the Next.js app.
create or replace function hris.payroll_run_json(r public.payroll_runs) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', r.id, 'period', r.period, 'status', r.status, 'createdAt', r.created_at,
    'paidAt', r.paid_at, 'employeeCount', coalesce(r.employee_count, 0)
  );
$$;

-- The fields of mapEmployee() the payroll components read: list rows, the
-- transfer CSV and the payslip (screen and PDF). Nothing else leaves the database.
create or replace function hris.payroll_employee_json(e public.employees) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', e.id, 'nik', e.nik, 'name', e.name, 'position', coalesce(e.position, ''),
    'team', e.team, 'status', e.status,
    'bankName', coalesce(e.bank_name, ''), 'bankAccount', coalesce(e.bank_account, '')
  );
$$;

-- ---- the payslip --------------------------------------------------------------

-- Per employee and month (YYYY-MM): what buildPayslip() takes from attendance
-- (computeRecap), approved overtime and approved unpaid leave, for the months
-- from p_from on. RLS decides which rows count, as in the Next.js app.
-- Overtime is summed in the order the web app adds it (requested_at newest
-- first, then id), because a float sum depends on the order.
create or replace function hris.payslip_inputs(p_from date, p_to date, p_employee uuid default null)
returns table (employee_id uuid, period text, working_days int, present_days int, absent_days int,
               overtime_pay float8, overtime_hours float8, unpaid_leave_days int)
language sql stable set search_path = '' as $$
  with att as (
    select a.employee_id, to_char(a.date, 'YYYY-MM') as period,
           count(*) filter (where a.status not in ('off', 'holiday'))::int as wd,
           count(*) filter (where a.status in ('present', 'late'))::int as pd,
           count(*) filter (where a.status = 'absent')::int as ad
      from public.attendance a
     where a.date between p_from and p_to and (p_employee is null or a.employee_id = p_employee)
     group by 1, 2
  ), ot as (
    select o.employee_id, to_char(o.date, 'YYYY-MM') as period,
           sum(coalesce(o.amount, 0)::float8 order by o.requested_at desc, o.id) as pay,
           sum(coalesce(o.hours, 0)::float8 order by o.requested_at desc, o.id) as hours
      from public.overtime_requests o
     where o.status = 'approved' and o.date between p_from and p_to
       and (p_employee is null or o.employee_id = p_employee)
     group by 1, 2
  ), lv as (
    select l.employee_id, to_char(l.start_date, 'YYYY-MM') as period, sum(coalesce(l.days, 0))::int as days
      from public.leave_requests l
     where l.type = 'unpaid' and l.status = 'approved' and l.start_date between p_from and p_to
       and (p_employee is null or l.employee_id = p_employee)
     group by 1, 2
  )
  select k.employee_id, k.period,
         coalesce(att.wd, 0), coalesce(att.pd, 0), coalesce(att.ad, 0),
         coalesce(ot.pay, 0), coalesce(ot.hours, 0), coalesce(lv.days, 0)
    from (select att.employee_id, att.period from att
          union select ot.employee_id, ot.period from ot
          union select lv.employee_id, lv.period from lv) k
    left join att on att.employee_id = k.employee_id and att.period = k.period
    left join ot on ot.employee_id = k.employee_id and ot.period = k.period
    left join lv on lv.employee_id = k.employee_id and lv.period = k.period;
$$;

-- buildPayslip() of the Next.js app, from the inputs above (absent inputs are
-- zero). Pay is the base salary plus allowance plus approved overtime, less
-- absence (base / working days per absent day) and approved unpaid leave
-- (base / 21 per day). Part-time: hourly rate x scheduled hours per day x days
-- present, with no deductions. No BPJS, no PPh 21.
-- extra_float_digits = 1 makes each float8 come out as its shortest exact
-- decimal, which is how JavaScript prints a number (the default of this
-- database, 0, would cut it to 15 significant digits).
create or replace function hris.payslip_calc(
  e public.employees, p_period text,
  p_working int, p_present int, p_absent int,
  p_ot_pay float8, p_ot_hours float8, p_unpaid_days int
) returns jsonb
language plpgsql immutable set search_path = '' set extra_float_digits = 1 as $$
declare
  v_run text := 'pr-' || p_period;
  v_base float8 := coalesce(e.base_salary, 0)::float8;
  v_allow float8 := coalesce(e.allowance, 0)::float8;
  v_working int := coalesce(p_working, 0);
  v_present int := coalesce(p_present, 0);
  v_ot_pay float8 := coalesce(p_ot_pay, 0);
  v_ot_hours float8 := floor(coalesce(p_ot_hours, 0) * 10 + 0.5) / 10;
  v_start int;
  v_end int;
  v_sched float8;
  v_rate float8;
  v_paid float8;
  v_pay float8;
  v_gross float8;
  v_daily float8;
  v_absence float8;
  v_unpaid float8;
begin
  if coalesce(e.contract_type, 'pkwt') = 'parttime' then
    -- scheduledHoursPerDay(): the work range in hours, 8 when it is not a range.
    v_start := extract(hour from coalesce(e.work_start, '08:00'::time))::int * 60
             + extract(minute from coalesce(e.work_start, '08:00'::time))::int;
    v_end := extract(hour from coalesce(e.work_end, '17:00'::time))::int * 60
           + extract(minute from coalesce(e.work_end, '17:00'::time))::int;
    v_sched := case when v_end <= v_start then 8::float8 else (v_end - v_start)::float8 / 60 end;
    v_rate := coalesce(e.hourly_rate, 0)::float8;
    v_paid := floor(v_sched * v_present * 10 + 0.5) / 10;
    v_pay := floor(v_rate * v_paid + 0.5);
    v_gross := v_pay + v_allow + v_ot_pay;
    return jsonb_build_object(
      'id', v_run || '-' || e.id, 'runId', v_run, 'employeeId', e.id, 'period', p_period,
      'workingDays', v_working, 'presentDays', v_present,
      'baseSalary', v_pay, 'allowance', v_allow,
      'hourlyRate', v_rate, 'paidHours', v_paid,
      'overtimePay', v_ot_pay, 'overtimeHours', v_ot_hours, 'absenceDeduction', 0,
      'unpaidLeaveDays', 0, 'unpaidLeaveDeduction', 0, 'grossPay', v_gross, 'netPay', v_gross);
  end if;

  v_daily := case when v_working > 0 then v_base / v_working else 0 end;
  v_absence := floor(v_daily * coalesce(p_absent, 0) + 0.5);
  v_unpaid := floor((v_base / 21) * coalesce(p_unpaid_days, 0) + 0.5);
  v_gross := v_base + v_allow + v_ot_pay;
  return jsonb_build_object(
    'id', v_run || '-' || e.id, 'runId', v_run, 'employeeId', e.id, 'period', p_period,
    'workingDays', v_working, 'presentDays', v_present,
    'baseSalary', v_base, 'allowance', v_allow,
    'overtimePay', v_ot_pay, 'overtimeHours', v_ot_hours, 'absenceDeduction', v_absence,
    'unpaidLeaveDays', coalesce(p_unpaid_days, 0), 'unpaidLeaveDeduction', v_unpaid,
    'grossPay', v_gross, 'netPay', v_gross - v_absence - v_unpaid);
end;
$$;

-- ---- Page data: /payroll --------------------------------------------------------

-- PayrollPage of the Next.js app. Ops mode (payroll.process or payroll.salary):
-- every active employee's payslips, months newest first, and the payroll runs.
-- Otherwise the caller's own payslips, or `notLinked` without an employee record.
-- Payslips exist only for months with attendance (any visible row) within the
-- last 12 months up to the current one, as buildHistory() does.
create or replace function hris.payroll_page() returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_today date := hris.wita(now())::date;
  v_period text := to_char(v_today, 'YYYY-MM');
  v_from date := (date_trunc('month', v_today) - interval '11 months')::date;
  v_to date := (date_trunc('month', v_today) + interval '1 month - 1 day')::date;
  v_ops boolean := hris.payroll_can('payroll.process') or hris.payroll_can('payroll.salary');
  v_me public.employees;
  v_periods text[];
begin
  select coalesce(array_agg(m.p order by m.p desc), '{}') into v_periods
    from (select distinct to_char(a.date, 'YYYY-MM') as p from public.attendance a where a.date >= v_from) m
   where m.p <= v_period;

  if not v_ops then
    select * into v_me from public.employees e where e.id = public.my_employee_id();
    if v_me.id is null then
      return jsonb_build_object('period', v_period, 'isOps', false, 'notLinked', true);
    end if;
    return jsonb_build_object(
      'period', v_period, 'isOps', false, 'notLinked', false,
      'employees', jsonb_build_array(hris.payroll_employee_json(v_me)),
      'slips', coalesce((
        select jsonb_agg(hris.payslip_calc(v_me, u.p, i.working_days, i.present_days, i.absent_days,
                                           i.overtime_pay, i.overtime_hours, i.unpaid_leave_days) order by u.o)
          from unnest(v_periods) with ordinality as u(p, o)
          left join hris.payslip_inputs(v_from, v_to, v_me.id) i on i.period = u.p), '[]'::jsonb),
      'runs', '[]'::jsonb);
  end if;

  return jsonb_build_object(
    'period', v_period, 'isOps', true, 'notLinked', false,
    'employees', coalesce((select jsonb_agg(hris.payroll_employee_json(e) order by e.id)
                             from public.employees e where e.status = 'active'), '[]'::jsonb),
    'slips', coalesce((
      select jsonb_agg(hris.payslip_calc(e, u.p, i.working_days, i.present_days, i.absent_days,
                                         i.overtime_pay, i.overtime_hours, i.unpaid_leave_days) order by u.o, e.id)
        from unnest(v_periods) with ordinality as u(p, o)
        cross join public.employees e
        left join hris.payslip_inputs(v_from, v_to) i on i.employee_id = e.id and i.period = u.p
       where e.status = 'active'), '[]'::jsonb),
    'runs', coalesce((select jsonb_agg(hris.payroll_run_json(r) order by r.period desc, r.id)
                        from public.payroll_runs r), '[]'::jsonb));
end;
$$;

-- ---- Page data: /payroll/{period}/{employeeId} ------------------------------------

-- PayslipPage of the Next.js app: one payslip. Ops here is payroll.process or
-- employees.manage (the Next.js detail page still checks employees.manage);
-- anyone else may open only their own. As in the web app, this page does not
-- pass leave requests to buildPayslip(), so it shows no unpaid-leave deduction.
-- A bad period, someone else's payslip or an unknown employee is a 404.
create or replace function hris.payslip_page(p jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_period text := coalesce(p ->> 'period', '');
  v_id text := coalesce(p ->> 'employeeId', '');
  v_ops boolean := hris.payroll_can('payroll.process') or hris.payroll_can('employees.manage');
  v_from date;
  v_emp public.employees;
  i record;
begin
  if v_period !~ '^\d{4}-(0[1-9]|1[0-2])$' then
    return jsonb_build_object('_status', 404, 'error', 'not_found');
  end if;
  if not v_ops and public.my_employee_id()::text is distinct from v_id then
    return jsonb_build_object('_status', 404, 'error', 'not_found');
  end if;
  if v_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    select * into v_emp from public.employees e where e.id = v_id::uuid;
  end if;
  if v_emp.id is null then
    return jsonb_build_object('_status', 404, 'error', 'not_found');
  end if;

  v_from := (v_period || '-01')::date;
  select * into i from hris.payslip_inputs(v_from, (v_from + interval '1 month - 1 day')::date, v_emp.id) x
   where x.period = v_period;
  return jsonb_build_object(
    'employee', hris.payroll_employee_json(v_emp),
    'slip', hris.payslip_calc(v_emp, v_period, i.working_days, i.present_days, i.absent_days,
                              i.overtime_pay, i.overtime_hours, 0));
end;
$$;

-- ---- POST /api/payroll: create (or return) the run of a period ---------------------

create or replace function hris.payroll_create(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_period text := case when jsonb_typeof(p -> 'period') = 'string' then p ->> 'period' else '' end;
  v_run public.payroll_runs;
  v_count int;
begin
  if v_period !~ '^\d{4}-(0[1-9]|1[0-2])$' then
    return jsonb_build_object('_status', 400, 'error', 'invalid_period');
  end if;
  -- Idempotent: a period has at most one run (unique constraint).
  select * into v_run from public.payroll_runs r where r.period = v_period;
  if v_run.id is not null then
    return jsonb_build_object('ok', true, 'run', hris.payroll_run_json(v_run));
  end if;
  select count(*)::int into v_count from public.employees e where e.status = 'active';
  begin
    insert into public.payroll_runs (period, status, employee_count)
    values (v_period, 'draft', v_count)
    returning * into v_run;
  exception when others then
    -- RLS refusal or a concurrent insert: the web app answers both alike.
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  return jsonb_build_object('ok', true, 'run', hris.payroll_run_json(v_run));
end;
$$;

-- ---- PATCH /api/payroll: move a run through draft → approved → paid --------------

create or replace function hris.payroll_advance(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_id text := p ->> 'id';
  v_status text := case when jsonb_typeof(p -> 'status') = 'string' then p ->> 'status' else '' end;
  v_run public.payroll_runs;
begin
  if coalesce(v_id, '') = '' or p -> 'id' in ('false'::jsonb, '0'::jsonb) then
    return jsonb_build_object('_status', 400, 'error', 'id_required');
  end if;
  if v_status not in ('draft', 'processing', 'approved', 'paid') then
    return jsonb_build_object('_status', 400, 'error', 'invalid_status');
  end if;
  begin
    update public.payroll_runs
       set status = v_status::public.payroll_status_t,
           paid_at = case when v_status = 'paid' then now() end
     where id = v_id::uuid
    returning * into v_run;
  exception when others then
    -- Not a uuid, or refused: the web app answers both alike.
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end;
  if v_run.id is null then
    return jsonb_build_object('_status', 403, 'error', 'forbidden_or_failed');
  end if;
  return jsonb_build_object('ok', true, 'run', hris.payroll_run_json(v_run));
end;
$$;

-- ---- Page data: /kpi --------------------------------------------------------------

-- KpiPage of the Next.js app: the KPI rows the caller may read (HR all, others
-- their own), in id order, and the employees they belong to. The scores are
-- computed by the page, as in the web app.
create or replace function hris.kpi_page() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'kpis', coalesce((select jsonb_agg(jsonb_build_object(
        'id', k.id, 'employeeId', k.employee_id, 'metric', k.metric, 'period', k.period,
        'target', coalesce(k.target, 0), 'actual', coalesce(k.actual, 0), 'unit', coalesce(k.unit, ''),
        'weight', coalesce(k.weight, 0)) order by k.id)
      from public.kpis k), '[]'::jsonb),
    'employees', coalesce((select jsonb_agg(jsonb_build_object(
        'id', e.id, 'name', e.name, 'position', coalesce(e.position, ''), 'team', e.team) order by e.id)
      from public.employees e
     where e.id in (select k.employee_id from public.kpis k)), '[]'::jsonb)
  );
$$;

revoke all on function hris.payroll_can(text) from public, anon;
revoke all on function hris.payroll_run_json(public.payroll_runs) from public, anon;
revoke all on function hris.payroll_employee_json(public.employees) from public, anon;
revoke all on function hris.payslip_inputs(date, date, uuid) from public, anon;
revoke all on function hris.payslip_calc(public.employees, text, int, int, int, float8, float8, int) from public, anon;
revoke all on function hris.payroll_page() from public, anon;
revoke all on function hris.payslip_page(jsonb) from public, anon;
revoke all on function hris.payroll_create(jsonb) from public, anon;
revoke all on function hris.payroll_advance(jsonb) from public, anon;
revoke all on function hris.kpi_page() from public, anon;

grant execute on function hris.payroll_can(text) to authenticated;
grant execute on function hris.payroll_run_json(public.payroll_runs) to authenticated;
grant execute on function hris.payroll_employee_json(public.employees) to authenticated;
grant execute on function hris.payslip_inputs(date, date, uuid) to authenticated;
grant execute on function hris.payslip_calc(public.employees, text, int, int, int, float8, float8, int) to authenticated;
grant execute on function hris.payroll_page() to authenticated;
grant execute on function hris.payslip_page(jsonb) to authenticated;
grant execute on function hris.payroll_create(jsonb) to authenticated;
grant execute on function hris.payroll_advance(jsonb) to authenticated;
grant execute on function hris.kpi_page() to authenticated;
