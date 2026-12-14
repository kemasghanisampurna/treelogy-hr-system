-- =============================================================================
-- 0111 · Attendance is written only through the clock, never directly
-- -----------------------------------------------------------------------------
-- Policies "self clock insert" / "self clock update" (0007) let an employee
-- write ANY column of their own attendance rows, of any date, straight through
-- the Supabase REST API with their own session: a clock-in at 07:00 from home,
-- or last month's "absent" turned into "present". The Next.js app needed them
-- because it wrote the row from its route with the employee's client; the VPS
-- app writes only through hris.attendance_clock, which validates the fence,
-- the selfie, the time and the first-clock-in rule before writing.
--
-- So the two functions an employee calls run as their owner (they already
-- scope every write to public.my_employee_id()), and the self policies go.
-- HR keeps its own policies (is_hr) for bulk edit and approvals.
-- Found by supabase/tests/qa_attendance_clock.sql (S26).
-- =============================================================================

alter function hris.attendance_clock(jsonb) security definer;
alter function hris.attendance_set_late_reason(jsonb) security definer;
revoke all on function hris.attendance_clock(jsonb) from public, anon;
revoke all on function hris.attendance_set_late_reason(jsonb) from public, anon;
grant execute on function hris.attendance_clock(jsonb) to authenticated;
grant execute on function hris.attendance_set_late_reason(jsonb) to authenticated;

drop policy if exists "self clock insert" on public.attendance;
drop policy if exists "self clock update" on public.attendance;

-- Out-of-area and off-day requests are filed by hris.attendance_clock; only HR
-- inserts one directly (an employee could otherwise file one already "approved").
drop policy if exists "create clock approval" on public.clock_approval_requests;
create policy "create clock approval" on public.clock_approval_requests
  for insert to authenticated with check (public.is_hr());
