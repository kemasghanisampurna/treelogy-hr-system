-- Foto profil karyawan.
--
-- Each person uploads their own photo from Profil (HR may set anyone's). The
-- file goes to the private bucket `avatars`, at `<employee id>/<uuid>.<ext>`
-- (the path the API's /api/files issues), and `employees.avatar_path` points at
-- it. Every signed-in user may read the bucket: photos are shown across the app
-- (org chart, employee list, top bar) so colleagues recognise each other.
--
-- `employees` itself is writable by HR only (RLS), so the path is set through a
-- SECURITY DEFINER function that checks who is asking and that the file exists.

alter table public.employees add column if not exists avatar_path text;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', false, 2097152, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

drop policy if exists "avatars upload" on storage.objects;
drop policy if exists "avatars read" on storage.objects;
drop policy if exists "avatars delete" on storage.objects;

create policy "avatars upload" on storage.objects for insert to authenticated
  with check (
    bucket_id = 'avatars'
    and ((storage.foldername(name))[1] = public.my_employee_id()::text or public.is_hr())
  );

create policy "avatars read" on storage.objects for select to authenticated
  using (bucket_id = 'avatars');

create policy "avatars delete" on storage.objects for delete to authenticated
  using (
    bucket_id = 'avatars'
    and ((storage.foldername(name))[1] = public.my_employee_id()::text or public.is_hr())
  );

-- { path: "<employee id>/<uuid>.<ext>" | null, employeeId?: uuid (HR only) }
-- Sets (or, with a null path, removes) the photo. Returns { ok, avatarPath }.
create or replace function hris.profile_set_avatar(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_me uuid := public.my_employee_id();
  v_emp uuid;
  v_path text := nullif(btrim(coalesce(p ->> 'path', '')), '');
begin
  begin
    v_emp := coalesce(nullif(p ->> 'employeeId', '')::uuid, v_me);
  exception when invalid_text_representation then
    raise exception 'invalid_input';
  end;
  if v_emp is null then
    raise exception 'Akun ini belum tertaut ke data karyawan.';
  end if;
  if v_emp is distinct from v_me and not public.is_hr() then
    raise exception 'Akses ditolak: hanya HR yang dapat mengganti foto orang lain.' using errcode = '42501';
  end if;
  if v_path is not null then
    if v_path !~ ('^' || v_emp::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$') then
      raise exception 'invalid_input';
    end if;
    if not exists (select 1 from storage.objects o where o.bucket_id = 'avatars' and o.name = v_path) then
      raise exception 'Foto belum terunggah. Coba lagi.';
    end if;
  end if;
  update public.employees set avatar_path = v_path where id = v_emp;
  if not found then
    raise exception 'Data karyawan tidak ditemukan.';
  end if;
  return jsonb_build_object('ok', true, 'avatarPath', v_path);
end;
$$;

revoke all on function hris.profile_set_avatar(jsonb) from public, anon;
grant execute on function hris.profile_set_avatar(jsonb) to authenticated;

-- The employee JSON of profile / org chart / directory screens gains the photo
-- and the birthday (day and month only, for the "kenali rekan" card: the year
-- and the rest of the private fields stay behind p_private).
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
    'hourlyRate', case when p_private then coalesce(e.hourly_rate, 0) else 0 end,
    'avatarPath', e.avatar_path,
    'birthDay', to_char(e.date_of_birth, 'MM-DD')
  )
$$;

-- The Karyawan list (HR) shows the photo too.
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
    'hourlyRate', coalesce(e.hourly_rate, 0),
    'avatarPath', e.avatar_path
  );
$$;
