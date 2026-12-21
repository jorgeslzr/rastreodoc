-- NULL conserva la regla de la oficina para cada tipo de seguimiento.
alter table public.agencies
  add column if not exists sent_days integer check (sent_days between 1 and 3650),
  add column if not exists rejected_days integer check (rejected_days between 1 and 3650);
drop policy if exists agency_initial_limits on public.agencies;
create policy agency_initial_limits on public.agencies as restrictive for insert to authenticated
  with check (sent_days is null and rejected_days is null);
drop policy if exists agency_deadline_edit on public.agencies;
create policy agency_deadline_edit on public.agencies for update to authenticated
  using ((select public.current_office_role()) in ('admin','supervisor'))
  with check ((select public.current_office_role()) in ('admin','supervisor'));
drop policy if exists agency_deadline_guard on public.agencies;
create policy agency_deadline_guard on public.agencies as restrictive for update to authenticated
  using ((select public.current_office_role()) in ('admin','supervisor'))
  with check ((select public.current_office_role()) in ('admin','supervisor'));
grant update(sent_days,rejected_days) on public.agencies to authenticated;
