-- Manual request revenue and net profit entry, independent of the price catalog.
begin;

alter table public.requests
  add column if not exists financials_manual boolean not null default false;

create or replace view public.request_workspace with (security_barrier = true) as
select r.id, r.requested_by, r.title, r.type, r.brand, r.store, r.requester, r.contact,
  r.created, r.deadline, r.status, r.completed_at,
  case when public.current_design_flow_role() = 'designer' and r.financials_manual then r.total_sales else null end as total_sales,
  case when public.current_design_flow_role() = 'designer' and r.financials_manual then r.total_cost else null end as total_cost,
  case when public.current_design_flow_role() = 'designer' and r.financials_manual then r.net_profit else null end as net_profit,
  r.designer_memos, r.review_done, r.priority, r.purpose, r.details, r.product, r.quantity,
  r.print_side, r.use, r.reference, r.ai, r.created_at, r.financials_manual
from public.requests r
where public.current_design_flow_role() = 'designer'
   or (public.current_design_flow_role() = 'sv' and r.requested_by = auth.uid());

grant select on public.request_workspace to authenticated;
notify pgrst, 'reload schema';
commit;
