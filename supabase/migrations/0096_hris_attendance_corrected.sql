-- =============================================================================
-- 0096 · A3: mark corrected attendance records
-- -----------------------------------------------------------------------------
-- `corrected` on each record tells the list and the detail that the day was
-- changed after it was first written: its status or times differ from an
-- earlier version, or (in the trail) a row was deleted. Filling in a late
-- reason is not a correction.
-- The 13 revisions written by the A1 backfill of 0095 get their reason.
-- =============================================================================

update public.attendance_revisions
   set reason = 'Alasan telat diisi dari pengajuan yang disetujui (migrasi 0095)'
 where reason is null and changed_by is null and kind = 'correction'
   and new_row is not null
   and (old_row - 'late_reason') = (new_row - 'late_reason');

create or replace function hris.attendance_corrected(p_attendance uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select 1 from public.attendance_revisions r
     where r.attendance_id = p_attendance and r.kind = 'correction'
       and (r.old_row -> 'status' is distinct from r.new_row -> 'status'
         or r.old_row -> 'clock_in' is distinct from r.new_row -> 'clock_in'
         or r.old_row -> 'clock_out' is distinct from r.new_row -> 'clock_out'));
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
    'lateReason', a.late_reason,
    'corrected', hris.attendance_corrected(a.id)
  );
$$;

revoke all on function hris.attendance_corrected(uuid) from public, anon;
grant execute on function hris.attendance_corrected(uuid) to authenticated;
