-- Approval workflow for new accounts.
-- Existing active users retain their current access and role.
alter table public.profiles
  add column if not exists status text;

update public.profiles
set status = case when ativo then 'active' else 'pending' end
where status is null;

alter table public.profiles
  alter column status set default 'pending',
  alter column status set not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.profiles'::regclass
      and conname = 'profiles_status_check'
  ) then
    alter table public.profiles
      add constraint profiles_status_check
      check (status in ('pending', 'active', 'blocked'));
  end if;
end $$;

alter table public.profiles alter column ativo set default false;

create or replace function private.criar_perfil_fiscal()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  insert into public.profiles(id, nome, role, ativo, status)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'nome', new.raw_user_meta_data->>'full_name'),
    'fiscal',
    false,
    'pending'
  )
  on conflict (id) do nothing;
  return new;
end;
$function$;

create or replace function private.is_active_user()
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from public.profiles p
    where p.id = (select auth.uid())
      and p.ativo = true
      and p.status = 'active'
      and p.role in ('admin', 'fiscal')
  );
$function$;

-- A user must not be able to approve themselves by editing their own profile.
drop policy if exists profiles_update_self_without_role_change on public.profiles;
create policy profiles_update_admin_only
on public.profiles
for update
to authenticated
using ((select private.is_admin()))
with check ((select private.is_admin()));

-- Apply the approval gate at the database boundary, not just in the UI.
drop policy if exists lombadas_read_authenticated on public.lombadas;
create policy lombadas_read_active
on public.lombadas
for select
to authenticated
using ((select private.is_active_user()));

drop policy if exists lombadas_insert_authenticated on public.lombadas;
create policy lombadas_insert_active
on public.lombadas
for insert
to authenticated
with check (
  created_by = (select auth.uid())
  and (select private.is_active_user())
);

drop policy if exists lombadas_update_owner_or_admin on public.lombadas;
create policy lombadas_update_active_owner_or_admin
on public.lombadas
for update
to authenticated
using (
  (select private.is_active_user())
  and (
    created_by = (select auth.uid())
    or (select private.is_admin())
  )
)
with check (
  (select private.is_active_user())
  and (
    created_by = (select auth.uid())
    or (select private.is_admin())
  )
);

-- Storage must follow the same rule for private inspection photos.
drop policy if exists fotos_read_authenticated on storage.objects;
create policy fotos_read_active
on storage.objects
for select
to authenticated
using (
  bucket_id = 'fotos-vistorias'
  and (select private.is_active_user())
);

drop policy if exists fotos_upload_authenticated on storage.objects;
create policy fotos_upload_active
on storage.objects
for insert
to authenticated
with check (
  bucket_id = 'fotos-vistorias'
  and (storage.foldername(name))[1] = (select auth.uid())::text
  and (select private.is_active_user())
);

drop policy if exists fotos_update_owner_or_admin on storage.objects;
create policy fotos_update_active_owner_or_admin
on storage.objects
for update
to authenticated
using (
  bucket_id = 'fotos-vistorias'
  and (select private.is_active_user())
  and (
    (storage.foldername(name))[1] = (select auth.uid())::text
    or (select private.is_admin())
  )
)
with check (
  bucket_id = 'fotos-vistorias'
  and (select private.is_active_user())
  and (
    (storage.foldername(name))[1] = (select auth.uid())::text
    or (select private.is_admin())
  )
);

-- Ensure the new status remains aligned when an administrator changes active state.
-- Keep map-point access aligned with the same active-account predicate.
drop policy if exists map_points_read_active on public.map_points;
create policy map_points_read_active
on public.map_points
for select
to authenticated
using ((select private.is_active_user()));

drop policy if exists map_points_insert_active on public.map_points;
create policy map_points_insert_active
on public.map_points
for insert
to authenticated
with check (
  created_by = (select auth.uid())
  and (select private.is_active_user())
);

drop policy if exists map_points_update_active on public.map_points;
create policy map_points_update_active
on public.map_points
for update
to authenticated
using ((select private.is_active_user()))
with check ((select private.is_active_user()));
