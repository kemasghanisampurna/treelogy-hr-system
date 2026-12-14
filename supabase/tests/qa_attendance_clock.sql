-- =============================================================================
-- QA · clock-in / clock-out (hris.attendance_clock, hris.clock_approval_decide)
-- -----------------------------------------------------------------------------
-- Runs every scenario through public.hris__api exactly as the API does (role
-- `authenticated`, RLS on), each in its own subtransaction that is rolled back,
-- then aborts the whole transaction with the report: NOTHING is written.
--
-- Times are passed as `clientTime` (accepted when 2 min ahead .. 12 h behind
-- the server), so run it between 05:30 and 23:59 WITA on a WORKING day of the
-- subject. Subject: a plain `role-employee` of team office, 08:00–17:00,
-- Mon–Fri, with no attendance today; approver: a `role-hr` profile.
-- Pass them in the first lines below.
-- =============================================================================
do $qa$
declare
  rep text := '';
  pass int := 0;
  fail int := 0;
  r jsonb;
  r2 jsonb;
  a public.attendance;
  q public.clock_approval_requests;
  n int;
  v_id uuid;
begin
  -- ---- helpers (temporary, rolled back with everything else) ---------------
  create function pg_temp.emp() returns uuid language sql as $f$ select '88aaa774-f1f4-4603-9e8a-b2335d85a780'::uuid $f$;
  create function pg_temp.usr() returns uuid language sql as $f$ select 'fefdfc41-e46d-4718-b4e0-5b44a9d0e915'::uuid $f$;
  create function pg_temp.hr()  returns uuid language sql as $f$ select '48a1fa96-2bb8-4ef2-b03e-99dcb25d0d35'::uuid $f$;
  create function pg_temp.d() returns date language sql as $f$ select (now() at time zone 'Asia/Makassar')::date $f$;
  create function pg_temp.t(hhmm text) returns text language sql as $f$
    select pg_temp.d()::text || 'T' || hhmm || case when length(hhmm) = 5 then ':00' else '' end || '+08:00' $f$;
  create function pg_temp.ts(hhmm text) returns timestamptz language sql as $f$ select pg_temp.t(hhmm)::timestamptz $f$;
  -- office fence centre
  create function pg_temp.body(dir text, hhmm text) returns jsonb language sql as $f$
    select jsonb_build_object('direction', dir, 'lat', -8.653918, 'lng', 115.153646, 'hasPhoto', true,
                              'clientTime', pg_temp.t(hhmm)) $f$;
  create function pg_temp.api(u uuid, sql text, a jsonb) returns jsonb language plpgsql as $f$
  declare res jsonb;
  begin
    res := public.hris__api(jsonb_build_object('sub', u, 'role', 'authenticated'), sql, a);
    reset role;
    perform set_config('request.jwt.claims', '', true);
    return res;
  end $f$;
  create function pg_temp.clk(a jsonb) returns jsonb language sql as $f$
    select pg_temp.api(pg_temp.usr(), 'select hris.attendance_clock($1)', a) $f$;
  create function pg_temp.decide(a jsonb) returns jsonb language sql as $f$
    select pg_temp.api(pg_temp.hr(), 'select hris.clock_approval_decide($1)', a) $f$;
  create function pg_temp.row() returns public.attendance language sql as $f$
    select * from public.attendance where employee_id = pg_temp.emp() and date = pg_temp.d() $f$;

  -- precondition
  if exists (select 1 from public.attendance where employee_id = pg_temp.emp() and date = pg_temp.d())
     or extract(dow from now() at time zone 'Asia/Makassar') not between 1 and 5 then
    raise exception 'QA precondition: subject already has attendance today, or today is not Mon–Fri';
  end if;

  -- =========================================================================
  -- S01 clock-in on time
  begin
    r := pg_temp.clk(pg_temp.body('in', '07:55')); a := pg_temp.row();
    rep := rep || E'\n' || case when r->>'ok' = 'true' and r->>'recorded' = 'true' and (r->>'lateMinutes')::int = 0
        and r->>'timeAdjusted' = 'false' and r->>'needsLateReason' = 'false'
        and a.status = 'present' and a.late_minutes = 0 and a.clock_in = pg_temp.ts('07:55') and a.source = 'mobile'
        and a.clock_in_photo = pg_temp.usr()::text || '/' || pg_temp.d() || '-in.jpg' and a.clock_out is null
        and a.clock_in_distance_m <= 100
      then 'PASS' else 'FAIL' end || ' S01 clock-in on time 07:55 → present, late 0 | ' || r::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S01 ' || sqlerrm;
  end;

  -- S02 08:00:59 is not late (whole minutes, as Next)
  begin
    r := pg_temp.clk(pg_temp.body('in', '08:00:59')); a := pg_temp.row();
    rep := rep || E'\n' || case when (r->>'lateMinutes')::int = 0 and a.status = 'present'
      then 'PASS' else 'FAIL' end || ' S02 clock-in 08:00:59 → not late | late=' || coalesce(a.late_minutes::text, 'null');
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S02 ' || sqlerrm;
  end;

  -- S03 late with a reason
  begin
    r := pg_temp.clk(pg_temp.body('in', '08:17') || '{"lateReason":"  macet di jalan  "}'); a := pg_temp.row();
    rep := rep || E'\n' || case when (r->>'lateMinutes')::int = 17 and a.status = 'late' and a.late_minutes = 17
        and a.late_reason = 'macet di jalan' and r->>'needsLateReason' = 'false'
      then 'PASS' else 'FAIL' end || ' S03 clock-in 08:17 → late 17, reason saved (trimmed) | ' || r::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S03 ' || sqlerrm;
  end;

  -- S04 late reason required: never blocks the clock-in, asks afterwards
  begin
    update public.attendance_settings set late_reason_required = true where id = 1;
    r := pg_temp.clk(pg_temp.body('in', '09:05')); a := pg_temp.row();
    rep := rep || E'\n' || case when r->>'recorded' = 'true' and r->>'needsLateReason' = 'true' and a.late_minutes = 65
        and a.late_reason is null
      then 'PASS' else 'FAIL' end || ' S04 reason required, none given → recorded + needsLateReason | ' || r::text;
    -- the follow-up save of the widget
    r2 := pg_temp.api(pg_temp.usr(), 'select hris.attendance_set_late_reason($1)',
                      jsonb_build_object('id', a.id, 'reason', 'ban bocor'));
    a := pg_temp.row();
    rep := rep || E'\n' || case when a.late_reason = 'ban bocor' and not hris.attendance_corrected(a.id)
      then 'PASS' else 'FAIL' end || ' S04b late reason saved afterwards, not a correction | ' || r2::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S04 ' || sqlerrm;
  end;

  -- S05 on time + reason given + required → reason ignored, nothing asked
  begin
    update public.attendance_settings set late_reason_required = true where id = 1;
    r := pg_temp.clk(pg_temp.body('in', '07:40') || '{"lateReason":"x"}'); a := pg_temp.row();
    rep := rep || E'\n' || case when r->>'needsLateReason' = 'false' and a.late_reason is null and a.status = 'present'
      then 'PASS' else 'FAIL' end || ' S05 on time: reason ignored, not asked';
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S05 ' || sqlerrm;
  end;

  -- S06 second clock-in never overwrites the first
  begin
    r := pg_temp.clk(pg_temp.body('in', '07:55'));
    r2 := pg_temp.clk(pg_temp.body('in', '08:30')); a := pg_temp.row();
    rep := rep || E'\n' || case when r2->>'duplicate' = 'true' and (r2->>'clockIn')::timestamptz = pg_temp.ts('07:55')
        and a.clock_in = pg_temp.ts('07:55') and a.status = 'present' and a.late_minutes = 0
      then 'PASS' else 'FAIL' end || ' S06 2nd clock-in 08:30 → duplicate, 07:55 kept | ' || r2::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S06 ' || sqlerrm;
  end;

  -- S07 clock-out without clock-in
  begin
    r := pg_temp.clk(pg_temp.body('out', '16:00')); a := pg_temp.row();
    rep := rep || E'\n' || case when (r->>'_status')::int = 400 and r->>'error' = 'not_clocked_in' and a.id is null
      then 'PASS' else 'FAIL' end || ' S07 clock-out without clock-in → 400 not_clocked_in, nothing written | ' || r::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S07 ' || sqlerrm;
  end;

  -- S08 normal day: in, out before work_end → no overtime; audit = clock_in/out only
  begin
    r := pg_temp.clk(pg_temp.body('in', '07:55'));
    r := pg_temp.clk(pg_temp.body('out', '16:30')); a := pg_temp.row();
    select count(*) into n from public.attendance_revisions where attendance_id = a.id and kind = 'correction';
    rep := rep || E'\n' || case when r->>'recorded' = 'true' and (r->>'overtimeMinutes')::int = 0
        and a.clock_out = pg_temp.ts('16:30') and a.overtime_minutes = 0
        and a.clock_out_photo = pg_temp.usr()::text || '/' || pg_temp.d() || '-out.jpg'
        and n = 0 and not hris.attendance_corrected(a.id)
      then 'PASS' else 'FAIL' end || ' S08 in 07:55 / out 16:30 → OT 0, not marked corrected | ' || r::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S08 ' || sqlerrm;
  end;

  -- S09 overtime minutes after work_end
  begin
    update public.employees set work_end = '15:00' where id = pg_temp.emp();
    r := pg_temp.clk(pg_temp.body('in', '07:55'));
    r := pg_temp.clk(pg_temp.body('out', '15:45')); a := pg_temp.row();
    rep := rep || E'\n' || case when (r->>'overtimeMinutes')::int = 45 and a.overtime_minutes = 45
      then 'PASS' else 'FAIL' end || ' S09 work_end 15:00, out 15:45 → OT 45 | ' || r::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S09 ' || sqlerrm;
  end;

  -- S10 clock-out earlier than clock-in (late offline replay)
  begin
    r := pg_temp.clk(pg_temp.body('in', '10:00'));
    r := pg_temp.clk(pg_temp.body('out', '09:30')); a := pg_temp.row();
    rep := rep || E'\n' || case when (r->>'_status')::int = 409 and r->>'error' = 'clock_out_before_in' and a.clock_out is null
      then 'PASS' else 'FAIL' end || ' S10 out 09:30 < in 10:00 → 409 clock_out_before_in | ' || r::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S10 ' || sqlerrm;
  end;

  -- S11 second clock-out replaces the first (as Next) — is it flagged as a correction?
  begin
    r := pg_temp.clk(pg_temp.body('in', '07:55'));
    r := pg_temp.clk(pg_temp.body('out', '15:00'));
    r := pg_temp.clk(pg_temp.body('out', '15:10')); a := pg_temp.row();
    rep := rep || E'\n' || case when r->>'recorded' = 'true' and a.clock_out = pg_temp.ts('15:10')
      then 'PASS' else 'FAIL' end || ' S11 2nd clock-out 15:10 replaces 15:00 (Next parity) | corrected='
      || hris.attendance_corrected(a.id)::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S11 ' || sqlerrm;
  end;

  -- S12 location missing
  begin
    r := pg_temp.clk(pg_temp.body('in', '07:55') - 'lat' - 'lng'); a := pg_temp.row();
    rep := rep || E'\n' || case when (r->>'_status')::int = 400 and r->>'error' = 'location_required' and a.id is null
      then 'PASS' else 'FAIL' end || ' S12 no location → 400 location_required | ' || r::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S12 ' || sqlerrm;
  end;

  -- S13 out of range, not confirmed
  begin
    r := pg_temp.clk(pg_temp.body('in', '07:55') || '{"lat": -8.663918}');
    select count(*) into n from public.clock_approval_requests where employee_id = pg_temp.emp() and date = pg_temp.d();
    a := pg_temp.row();
    rep := rep || E'\n' || case when (r->>'_status')::int = 403 and r->>'error' = 'out_of_range'
        and (r->>'distance')::int between 1100 and 1125 and (r->>'maxRadius')::int = 100 and a.id is null and n = 0
      then 'PASS' else 'FAIL' end || ' S13 1.1 km away → 403 out_of_range, nothing written | ' || r::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S13 ' || sqlerrm;
  end;

  -- S14 just inside / just outside the radius (100 m)
  begin
    -- 0.0009° lat ≈ 100.1 m; 0.00089° ≈ 99.0 m
    r := pg_temp.clk(pg_temp.body('in', '07:55') || jsonb_build_object('lat', -8.653918 - 0.00089));
    r2 := pg_temp.clk(pg_temp.body('in', '07:56') || jsonb_build_object('lat', -8.653918 - 0.00091));
    rep := rep || E'\n' || case when r->>'recorded' = 'true' and (r->>'distance')::int <= 100
        and (r2->>'duplicate' = 'true' or r2->>'error' = 'out_of_range')
      then 'PASS' else 'FAIL' end || ' S14 99 m → accepted | ' || (r->>'distance') || ' m; 101 m → '
      || coalesce(r2->>'error', 'ok') || ' ' || coalesce(r2->>'distance', '');
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S14 ' || sqlerrm;
  end;

  -- S15 out of range confirmed → request for HR (idempotent), HR approves → attendance with the note as late reason
  begin
    select count(*) into n from public.notifications;
    r := pg_temp.clk(pg_temp.body('in', '07:55') || '{"lat": -8.663918, "confirmOutOfRange": true, "note": "kunjungan supplier"}');
    r2 := pg_temp.clk(pg_temp.body('in', '07:58') || '{"lat": -8.663918, "confirmOutOfRange": true}');
    select * into q from public.clock_approval_requests where employee_id = pg_temp.emp() and date = pg_temp.d();
    a := pg_temp.row();
    rep := rep || E'\n' || case when r->>'pending' = 'true' and r2->>'pending' = 'true' and a.id is null
        and q.status = 'pending' and q.direction = 'in' and q.kind = 'out_of_area' and q.note = 'kunjungan supplier'
        and q.photo_path like '%-in-oor.jpg'
        and (select count(*) from public.clock_approval_requests where employee_id = pg_temp.emp() and date = pg_temp.d()) = 1
        and (select count(*) from public.notifications) > n
      then 'PASS' else 'FAIL' end || ' S15 confirmed out of range → 1 pending request, HR notified, no attendance yet';
    r := pg_temp.decide(jsonb_build_object('id', q.id, 'status', 'approved', 'approver', 'QA HR')); a := pg_temp.row();
    rep := rep || E'\n' || case when r->>'ok' = 'true' and a.clock_in = q.requested_at
        and a.late_minutes = greatest(0, hris.wita_minutes(q.requested_at) - 480)
        and (a.late_minutes = 0 or a.late_reason = 'kunjungan supplier')
      then 'PASS' else 'FAIL' end || ' S15b HR approves → attendance at request time, note kept as late reason | late='
      || coalesce(a.late_minutes::text, 'null') || ' ' || r::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S15 ' || sqlerrm;
  end;

  -- S16 photo required / optional
  begin
    r := pg_temp.clk(pg_temp.body('in', '07:55') || '{"hasPhoto": false}'); a := pg_temp.row();
    rep := rep || E'\n' || case when (r->>'_status')::int = 400 and r->>'error' = 'photo_required' and a.id is null
      then 'PASS' else 'FAIL' end || ' S16 no selfie → 400 photo_required';
    update public.attendance_settings set require_photo = false where id = 1;
    r := pg_temp.clk(pg_temp.body('in', '07:55') || '{"hasPhoto": false}'); a := pg_temp.row();
    rep := rep || E'\n' || case when r->>'recorded' = 'true' and a.clock_in_photo is null
      then 'PASS' else 'FAIL' end || ' S16b selfie optional → recorded, no photo path';
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S16 ' || sqlerrm;
  end;

  -- S17 location optional
  begin
    update public.attendance_settings set require_location = false where id = 1;
    r := pg_temp.clk(pg_temp.body('in', '07:55') - 'lat' - 'lng'); a := pg_temp.row();
    rep := rep || E'\n' || case when r->>'recorded' = 'true' and a.clock_in_lat is null and a.clock_in_distance_m is null
      then 'PASS' else 'FAIL' end || ' S17 location optional → recorded without coordinates';
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S17 ' || sqlerrm;
  end;

  -- S18 device time: trusted window and fallbacks
  begin
    r := pg_temp.clk(pg_temp.body('in', '07:55') || jsonb_build_object('clientTime', (now() + interval '10 minutes')::text));
    a := pg_temp.row();
    rep := rep || E'\n' || case when r->>'timeAdjusted' = 'true' and a.clock_in_adjusted
        and abs(extract(epoch from a.clock_in - clock_timestamp())) < 60
      then 'PASS' else 'FAIL' end || ' S18 device 10 min ahead → server time, marked adjusted';
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S18 ' || sqlerrm;
  end;
  begin
    r := pg_temp.clk(pg_temp.body('in', '07:55') || jsonb_build_object('clientTime', (now() - interval '13 hours')::text));
    r2 := pg_temp.clk(pg_temp.body('out', '07:55') || '{"clientTime": "bukan-tanggal"}');
    a := pg_temp.row();
    rep := rep || E'\n' || case when r->>'timeAdjusted' = 'true' and r2->>'timeAdjusted' = 'true' and a.clock_out_adjusted
      then 'PASS' else 'FAIL' end || ' S18b 13 h old / unparsable device time → server time, adjusted | ' || r2::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S18b ' || sqlerrm;
  end;
  begin
    r := pg_temp.clk(pg_temp.body('in', '07:55') || jsonb_build_object('clientTime', (now() + interval '60 seconds')::text));
    a := pg_temp.row();
    rep := rep || E'\n' || case when r->>'timeAdjusted' = 'false' and not a.clock_in_adjusted
        and a.clock_in > now() + interval '50 seconds'
      then 'PASS' else 'FAIL' end || ' S18c device 60 s ahead → device time kept (2 min tolerance)';
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S18c ' || sqlerrm;
  end;

  -- S19 the day is the WITA day, not the UTC day
  begin
    r := pg_temp.clk(pg_temp.body('in', '07:30') || jsonb_build_object('clientTime', (pg_temp.d() - 1)::text || 'T23:30:00Z'));
    a := pg_temp.row();
    rep := rep || E'\n' || case when a.id is not null and a.date = pg_temp.d() and a.late_minutes = 0 and r->>'timeAdjusted' = 'false'
      then 'PASS' else 'FAIL' end || ' S19 23:30 UTC yesterday = 07:30 WITA today → today''s row, on time | ' || r::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S19 ' || sqlerrm;
  end;

  -- S20 a row HR created beforehand (bulk edit) is filled, its stale clock-out cleared
  begin
    insert into public.attendance (employee_id, date, status, clock_out, source)
    values (pg_temp.emp(), pg_temp.d(), 'absent', pg_temp.ts('06:00'), 'manual');
    r := pg_temp.clk(pg_temp.body('in', '07:55')); a := pg_temp.row();
    rep := rep || E'\n' || case when r->>'recorded' = 'true' and r->>'duplicate' is null and a.status = 'present'
        and a.clock_in = pg_temp.ts('07:55') and a.clock_out is null and not hris.attendance_corrected(a.id)
        and exists (select 1 from public.attendance_revisions where attendance_id = a.id and kind = 'clock_in')
      then 'PASS' else 'FAIL' end || ' S20 pre-made row filled, stale clock-out cleared, logged as clock_in | ' || r::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S20 ' || sqlerrm;
  end;

  -- S21 off day, swap: held for HR; out before approval stored; approval writes both; later out updates
  begin
    update public.employees set work_days = array[2,3,4,5,6] where id = pg_temp.emp();
    r := pg_temp.clk(pg_temp.body('in', '07:55'));
    select * into q from public.clock_approval_requests where employee_id = pg_temp.emp() and date = pg_temp.d();
    rep := rep || E'\n' || case when r->>'pending' = 'true' and r->>'offDay' = 'true' and pg_temp.row() is null
        and q.kind = 'off_day' and q.off_day_choice = 'swap' and q.requested_at = pg_temp.ts('07:55')
      then 'PASS' else 'FAIL' end || ' S21 off day in → pending request (swap) at tap time, no attendance | ' || r::text;
    r := pg_temp.clk(pg_temp.body('out', '12:00'));
    select * into q from public.clock_approval_requests where id = q.id;
    rep := rep || E'\n' || case when r->>'pending' = 'true' and q.clock_out_at = pg_temp.ts('12:00')
      then 'PASS' else 'FAIL' end || ' S21b off day out before approval → kept on the request';
    select count(*) into n from public.tabungan_libur_entries where employee_id = pg_temp.emp();
    r := pg_temp.decide(jsonb_build_object('id', q.id, 'status', 'approved', 'approver', 'QA HR')); a := pg_temp.row();
    rep := rep || E'\n' || case when a.clock_in = pg_temp.ts('07:55') and a.clock_out = pg_temp.ts('12:00')
        and a.off_day_choice = 'swap' and a.late_minutes = 0
        and (select count(*) from public.tabungan_libur_entries where employee_id = pg_temp.emp()) = n + 1
      then 'PASS' else 'FAIL' end || ' S21c HR approves → attendance 07:55–12:00 + 1 day saved (tabungan) | ' || r::text;
    r := pg_temp.clk(pg_temp.body('out', '13:00')); a := pg_temp.row();
    rep := rep || E'\n' || case when r->>'recorded' = 'true' and a.clock_out = pg_temp.ts('13:00')
      then 'PASS' else 'FAIL' end || ' S21d out again after approval → attendance clock-out 13:00 | ' || r::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S21 ' || sqlerrm;
  end;

  -- S22 off day, overtime: approved first, clock-out afterwards → overtime request
  begin
    update public.employees set work_days = array[2,3,4,5,6] where id = pg_temp.emp();
    r := pg_temp.clk(pg_temp.body('in', '08:00') || '{"offDayChoice":"overtime"}');
    select * into q from public.clock_approval_requests where employee_id = pg_temp.emp() and date = pg_temp.d();
    r := pg_temp.decide(jsonb_build_object('id', q.id, 'status', 'approved', 'approver', 'QA HR'));
    r := pg_temp.clk(pg_temp.body('out', '12:30')); a := pg_temp.row();
    rep := rep || E'\n' || case when q.off_day_choice = 'overtime' and r->>'recorded' = 'true' and a.clock_out = pg_temp.ts('12:30')
        and exists (select 1 from public.overtime_requests o where o.employee_id = pg_temp.emp() and o.date = pg_temp.d()
                     and o.hours = 4.5 and o.status = 'approved')
      then 'PASS' else 'FAIL' end || ' S22 off day overtime 08:00–12:30 → overtime 4.5 h approved | ' || r::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S22 ' || sqlerrm;
  end;

  -- S23 off day clock-out without a clock-in
  begin
    update public.employees set work_days = array[2,3,4,5,6] where id = pg_temp.emp();
    r := pg_temp.clk(pg_temp.body('out', '12:30'));
    rep := rep || E'\n' || case when (r->>'_status')::int = 400 and r->>'error' = 'not_clocked_in'
      then 'PASS' else 'FAIL' end || ' S23 off day out without in → 400 not_clocked_in';
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S23 ' || sqlerrm;
  end;

  -- S24 holidays: public → off day; religious only for that religion
  begin
    insert into public.holidays (date, name, type) values (pg_temp.d(), 'QA libur nasional', 'public');
    r := pg_temp.clk(pg_temp.body('in', '07:55'));
    rep := rep || E'\n' || case when r->>'offDay' = 'true' and pg_temp.row() is null
      then 'PASS' else 'FAIL' end || ' S24 public holiday → off-day request';
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S24 ' || sqlerrm;
  end;
  begin
    update public.employees set religion = 'hindu' where id = pg_temp.emp();
    insert into public.holidays (date, name, type, religion) values (pg_temp.d(), 'QA hari raya', 'religious', 'hindu');
    r := pg_temp.clk(pg_temp.body('in', '07:55'));
    rep := rep || E'\n' || case when r->>'offDay' = 'true' then 'PASS' else 'FAIL' end
      || ' S24b religious holiday of own religion → off day';
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S24b ' || sqlerrm;
  end;
  begin
    update public.employees set religion = 'islam' where id = pg_temp.emp();
    insert into public.holidays (date, name, type, religion) values (pg_temp.d(), 'QA hari raya', 'religious', 'hindu');
    r := pg_temp.clk(pg_temp.body('in', '07:55'));
    rep := rep || E'\n' || case when r->>'recorded' = 'true' and r->>'offDay' is null then 'PASS' else 'FAIL' end
      || ' S24c religious holiday of another religion → normal workday';
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S24c ' || sqlerrm;
  end;

  -- S25 team without its own fence → default office fence (50 m), as Next
  begin
    delete from public.team_geofences where team::text = 'office';
    r := pg_temp.clk(pg_temp.body('in', '07:55'));
    rep := rep || E'\n' || case when r->>'error' = 'out_of_range' and (r->>'maxRadius')::int = 50
      then 'PASS' else 'FAIL' end || ' S25 no team fence → default fence (50 m) | ' || r::text;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S25 ' || sqlerrm;
  end;

  -- S26 an employee cannot write attendance or approved requests directly (REST API), only through the clock
  begin
    r := pg_temp.clk(pg_temp.body('in', '09:30'));      -- a real, late clock-in to tamper with
    perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.usr(), 'role', 'authenticated')::text, true);
    set local role authenticated;
    begin
      update public.attendance set clock_in = pg_temp.ts('07:00'), status = 'present', late_minutes = 0
       where employee_id = public.my_employee_id();
      get diagnostics n = row_count;
    exception when others then n := -1;
    end;
    begin
      insert into public.attendance (employee_id, date, clock_in, status, late_minutes)
      values (public.my_employee_id(), pg_temp.d() - 1, pg_temp.ts('07:00') - interval '1 day', 'present', 0);
      v_id := null;
    exception when others then v_id := '00000000-0000-0000-0000-000000000001';
    end;
    begin
      insert into public.clock_approval_requests (employee_id, date, direction, status)
      values (public.my_employee_id(), pg_temp.d(), 'out', 'approved');
      pass := -1;
    exception when others then pass := 0;
    end;
    reset role;
    a := pg_temp.row();
    rep := rep || E'\n' || case when n <= 0 and v_id is not null and pass = 0 and a.late_minutes = 90
        and a.clock_in = pg_temp.ts('09:30')
      then 'PASS' else 'FAIL' end || ' S26 direct REST writes refused (update rows=' || n
      || ', insert past day ' || case when v_id is null then 'ALLOWED' else 'refused' end
      || ', self-approved request ' || case when pass = -1 then 'ALLOWED' else 'refused' end || ')';
    pass := 0;
    raise exception using errcode = 'QA000';
  exception when sqlstate 'QA000' then null; when others then rep := rep || E'\nERROR S26 ' || sqlerrm;
  end;

  select count(*) filter (where l like 'PASS%'), count(*) filter (where l like 'FAIL%' or l like 'ERROR%')
    into pass, fail from regexp_split_to_table(rep, E'\n') l;
  raise exception 'QA RESULT: % pass, % fail%', pass, fail, rep;
end $qa$;
