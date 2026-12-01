-- Safe financial snapshots and strict account ownership for request data.
begin;

alter table public.price_items
  add column if not exists unit_cost_krw integer check (unit_cost_krw is null or unit_cost_krw >= 0);

alter table public.requests
  add column if not exists requested_by uuid references auth.users(id) on delete set null,
  add column if not exists total_sales numeric(14,2),
  add column if not exists total_cost numeric(14,2),
  add column if not exists net_profit numeric(14,2);

-- Keep the existing account link; backfill only unambiguous legacy SV names.
update public.requests r
set requested_by = p.user_id
from public.profiles p
where p.role = 'sv'
  and r.requested_by is null
  and r.requester = p.display_name
  and (select count(*) from public.profiles same_name where same_name.role = 'sv' and same_name.display_name = p.display_name) = 1;
create index if not exists requests_requested_by_created_idx
  on public.requests(requested_by, created desc);

-- Prevent SV clients from reading financial columns directly; expose only role-filtered views.
revoke select on public.requests from public, anon, authenticated;
grant select (id, requested_by) on public.requests to authenticated;
create or replace view public.request_workspace with (security_barrier = true) as
select r.id, r.requested_by, r.title, r.type, r.brand, r.store, r.requester, r.contact,
  r.created, r.deadline, r.status, r.completed_at,
  case when public.current_design_flow_role() = 'designer' then r.total_sales else null end as total_sales,
  case when public.current_design_flow_role() = 'designer' then r.total_cost else null end as total_cost,
  case when public.current_design_flow_role() = 'designer' then r.net_profit else null end as net_profit,
  r.designer_memos, r.review_done, r.priority, r.purpose, r.details, r.product, r.quantity,
  r.print_side, r.use, r.reference, r.ai, r.created_at
from public.requests r
where public.current_design_flow_role() = 'designer'
   or (public.current_design_flow_role() = 'sv' and r.requested_by = auth.uid());
grant select on public.request_workspace to authenticated;

revoke select on public.price_items from public, anon, authenticated;
create or replace view public.price_items_workspace with (security_barrier = true) as
select p.id, p.product, p.size, p.material, p.unit_price_krw,
  case when public.current_design_flow_role() = 'designer' then p.unit_cost_krw else null end as unit_cost_krw,
  p.minimum_quantity, p.jeju_shipping_krw, p.is_active, p.updated_at, p.print_side, p.quantity_tiers
from public.price_items p
where public.current_design_flow_role() = 'designer'
   or (public.current_design_flow_role() = 'sv' and p.is_active);
grant select on public.price_items_workspace to authenticated;
notify pgrst, 'reload schema';

-- The views run with their owner privileges; grant those roles source reads only.
do $$
declare
  view_owner name;
begin
  for view_owner in
    select distinct pg_get_userbyid(c.relowner)::name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind = 'v'
      and c.relname in ('request_workspace', 'price_items_workspace')
  loop
    if view_owner not in ('anon', 'authenticated') then
      execute format('grant select on public.requests, public.price_items to %I', view_owner);
    end if;
  end loop;
end $$;

-- Designer accounts retain workspace-wide access. SV access must match auth.uid().
drop policy if exists "staff can read requests" on public.requests;
create policy "staff can read requests" on public.requests
  for select to authenticated using (
    public.current_design_flow_role() = 'designer'
    or (public.current_design_flow_role() = 'sv' and requested_by = auth.uid())
  );

drop policy if exists "staff can add requests" on public.requests;
create policy "staff can add requests" on public.requests
  for insert to authenticated with check (
    public.current_design_flow_role() = 'designer'
    or (public.current_design_flow_role() = 'sv' and requested_by = auth.uid()
        and requester = (select display_name from public.profiles where user_id = auth.uid()))
  );
drop policy if exists "staff can delete own requests" on public.requests;
create policy "staff can delete own requests" on public.requests
  for delete to authenticated using (
    public.current_design_flow_role() = 'designer'
    or (public.current_design_flow_role() = 'sv' and requested_by = auth.uid())
  );

drop policy if exists "sv can read tasks" on public.tasks;
drop policy if exists "sv can read own request tasks" on public.tasks;
create policy "sv can read own request tasks" on public.tasks
  for select to authenticated using (
    public.current_design_flow_role() = 'sv'
    and exists (select 1 from public.requests r where r.id = tasks.request_id and r.requested_by = auth.uid())
  );

drop policy if exists "staff reads request items" on public.request_items;
create policy "staff reads request items" on public.request_items
  for select to authenticated using (
    public.current_design_flow_role() = 'designer'
    or (public.current_design_flow_role() = 'sv' and exists (
      select 1 from public.requests r where r.id = request_items.request_id and r.requested_by = auth.uid()
    ))
  );

drop policy if exists "staff can read design files" on public.design_files;
create policy "staff can read design files" on public.design_files
  for select to authenticated using (
    public.current_design_flow_role() = 'designer'
    or (public.current_design_flow_role() = 'sv' and exists (
      select 1 from public.requests r where r.id = design_files.request_id and r.requested_by = auth.uid()
    ))
  );

drop policy if exists "staff can read design flow files" on storage.objects;
create policy "staff can read design flow files" on storage.objects
  for select to authenticated using (
    bucket_id = 'design-flow-files'
    and (public.current_design_flow_role() = 'designer'
      or (public.current_design_flow_role() = 'sv' and exists (
        select 1 from public.requests r
        where r.id = (storage.foldername(name))[1] and r.requested_by = auth.uid()
      )))
  );

drop policy if exists "sv reads shared task notes" on public.task_notes;
create policy "sv reads shared task notes" on public.task_notes
  for select to authenticated using (
    public.current_design_flow_role() = 'sv'
    and note_type in ('sv_shared','additional')
    and exists (select 1 from public.tasks t join public.requests r on r.id = t.request_id
      where t.id = task_notes.task_id and r.requested_by = auth.uid())
  );


-- SV uploads must also be attached to their own requests.
drop policy if exists "staff can upload allowed design files" on public.design_files;
create policy "staff can upload allowed design files" on public.design_files
  for insert to authenticated with check (
    uploaded_by = auth.uid()
    and (
      public.current_design_flow_role() = 'designer'
      or (public.current_design_flow_role() = 'sv' and kind = 'request_attachment'
        and exists (select 1 from public.requests r where r.id = design_files.request_id and r.requested_by = auth.uid()))
    )
  );

drop policy if exists "staff can upload design flow files" on storage.objects;
create policy "staff can upload design flow files" on storage.objects
  for insert to authenticated with check (
    bucket_id = 'design-flow-files'
    and (public.current_design_flow_role() = 'designer'
      or (public.current_design_flow_role() = 'sv'
        and (storage.foldername(name))[2] = 'request_attachment'
        and exists (select 1 from public.requests r
          where r.id = (storage.foldername(name))[1] and r.requested_by = auth.uid())))
  );


commit;
