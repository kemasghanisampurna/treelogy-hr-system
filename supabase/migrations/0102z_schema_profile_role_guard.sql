-- =============================================================================
-- 0102z · PROPOSED, NOT APPLIED: close self-promotion through `profiles`
-- -----------------------------------------------------------------------------
-- Found while porting PATCH /api/users (module people, migration 0102).
--
-- 1. The RLS policy "assign roles" on public.profiles allows UPDATE when
--    `has_perm('access.users') OR id = auth.uid()`. The second half exists so a
--    user can touch their own profile, but nothing limits WHICH columns: any
--    signed-in user can set their own `role_id` (e.g. 'role-admin') or `role`
--    straight through PostgREST with the publishable key, or through the
--    Next.js PATCH /api/users with their own employeeId. The Rust route already
--    refuses this (hris.users_assign_role checks access.users itself); the
--    database still allows it. The trigger below makes the database refuse it.
--
-- 2. public.is_super_admin() and public.guard_super_admin() have no
--    search_path and name `profiles` / `is_super_admin()` unqualified, so they
--    fail when called from a function with `set search_path = ''` (the hris
--    convention). hris.super_admin_set works around it; this fixes the cause.
--
-- Review, then apply with the other schema changes. Safe to re-run.
-- =============================================================================

create or replace function public.guard_profile_role() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if (new.role_id is distinct from old.role_id or new.role is distinct from old.role)
     and auth.uid() is not null                 -- service role / SQL editor: allowed
     and not public.has_perm('access.users') then
    raise exception 'not authorized to change role' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_guard_profile_role on public.profiles;
create trigger trg_guard_profile_role before update on public.profiles
  for each row execute function public.guard_profile_role();

create or replace function public.is_super_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select p.is_super_admin from public.profiles p where p.id = auth.uid()), false)
      or coalesce(lower(auth.jwt() ->> 'email') = 'kemasghani123@gmail.com', false);
$$;

create or replace function public.guard_super_admin() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.is_super_admin is distinct from old.is_super_admin then
    if not (auth.uid() is null or public.is_super_admin()) then
      raise exception 'not authorized to change is_super_admin';
    end if;
  end if;
  return new;
end;
$$;
