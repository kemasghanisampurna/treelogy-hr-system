-- Detail Slip Gaji: someone else's payslip needs payroll.process or
-- payroll.salary, as on the Payroll page. employees.manage alone (manage
-- employee data) no longer opens other people's pay. Fixed the same way in
-- the Next.js detail page (commit b4261eb on main). Function only.

create or replace function hris.payslip_page(p jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_period text := coalesce(p ->> 'period', '');
  v_id text := coalesce(p ->> 'employeeId', '');
  v_ops boolean := hris.payroll_can('payroll.process') or hris.payroll_can('payroll.salary');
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
