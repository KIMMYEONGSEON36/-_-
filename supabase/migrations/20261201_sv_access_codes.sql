-- SV access codes are administered only through the protected Vercel API.
-- Each active code is linked to a dedicated Supabase Auth identity so existing RLS
-- continues to enforce request ownership and designer-only financial visibility.
begin;

create table if not exists public.sv_access_codes (
  id uuid primary key default gen_random_uuid(),
  sv_name text not null,
  brand_name text not null,
  access_code text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  auth_user_id uuid references auth.users(id) on delete set null
);

alter table public.sv_access_codes add column if not exists auth_user_id uuid references auth.users(id) on delete set null;
-- Idempotent compatibility for projects that have not applied the earlier manual-financial patch yet.
alter table public.requests
  add column if not exists total_sales numeric(14,2),
  add column if not exists total_cost numeric(14,2),
  add column if not exists net_profit numeric(14,2),
  add column if not exists financials_manual boolean not null default false;
create unique index if not exists sv_access_codes_access_code_ci_uidx on public.sv_access_codes (lower(access_code));
create unique index if not exists sv_access_codes_auth_user_uidx on public.sv_access_codes (auth_user_id) where auth_user_id is not null;
alter table public.sv_access_codes enable row level security;
revoke all on public.sv_access_codes from public, anon, authenticated;
grant select, insert, update, delete on public.sv_access_codes to service_role;
grant usage on schema public to authenticated;

-- Persist failed code-entry throttling across serverless instances without storing raw IP addresses.
create table if not exists public.sv_access_code_attempts (
  ip_hash text primary key,
  window_started_at timestamptz not null default now(),
  attempt_count integer not null default 0
);
alter table public.sv_access_code_attempts enable row level security;
revoke all on public.sv_access_code_attempts from public, anon, authenticated;
grant select, insert, update, delete on public.sv_access_code_attempts to service_role;
create or replace function public.sv_access_code_attempt_allowed(p_ip_hash text)
returns boolean language plpgsql security definer set search_path = public
as $$
declare attempts integer;
begin
  insert into public.sv_access_code_attempts(ip_hash, window_started_at, attempt_count)
  values (p_ip_hash, now(), 1)
  on conflict (ip_hash) do update set
    window_started_at = case when public.sv_access_code_attempts.window_started_at < now() - interval '15 minutes' then now() else public.sv_access_code_attempts.window_started_at end,
    attempt_count = case when public.sv_access_code_attempts.window_started_at < now() - interval '15 minutes' then 1 else public.sv_access_code_attempts.attempt_count + 1 end
  returning attempt_count into attempts;
  return attempts <= 12;
end
$$;
revoke all on function public.sv_access_code_attempt_allowed(text) from public, anon, authenticated;
grant execute on function public.sv_access_code_attempt_allowed(text) to service_role;

create or replace function public.sv_can_view_request(p_requester text, p_brand text)
returns boolean language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.sv_access_codes c
    where c.auth_user_id = auth.uid() and c.is_active
      and (c.sv_name = p_requester or c.brand_name = '전체' or c.brand_name = p_brand)
  )
$$;
revoke all on function public.sv_can_view_request(text, text) from public, anon;
grant execute on function public.sv_can_view_request(text, text) to authenticated;

create or replace function public.current_design_flow_role()
returns text language sql stable security definer set search_path = public
as $$
  select case
    when p.role = 'designer' then 'designer'
    when p.role = 'sv' and exists (
      select 1 from public.sv_access_codes c
      where c.auth_user_id = p.user_id and c.is_active
    ) then 'sv'
    else null
  end
  from public.profiles p where p.user_id = auth.uid()
$$;
revoke all on function public.current_design_flow_role() from public, anon;
grant execute on function public.current_design_flow_role() to authenticated;

-- Preserve the existing workspace view columns; only widen SV visibility to the
-- active code's own name and assigned brand. Financial fields remain designer-only.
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
   or (public.current_design_flow_role() = 'sv' and (
     r.requested_by = auth.uid() or public.sv_can_view_request(r.requester, r.brand)
   ));
grant select on public.request_workspace to authenticated;

-- Related detail data follows the same owner/name/brand scope as request_workspace.
drop policy if exists "sv can read own request tasks" on public.tasks;
create policy "sv can read own request tasks" on public.tasks for select to authenticated using (
  public.current_design_flow_role() = 'sv' and exists (
    select 1 from public.requests r where r.id = tasks.request_id and (
      r.requested_by = auth.uid() or public.sv_can_view_request(r.requester, r.brand)
    )
  )
);

drop policy if exists "staff reads request items" on public.request_items;
create policy "staff reads request items" on public.request_items for select to authenticated using (
  public.current_design_flow_role() = 'designer'
  or (public.current_design_flow_role() = 'sv' and exists (
    select 1 from public.requests r where r.id = request_items.request_id and (
      r.requested_by = auth.uid() or public.sv_can_view_request(r.requester, r.brand)
    )
  ))
);

drop policy if exists "staff can read design files" on public.design_files;
create policy "staff can read design files" on public.design_files for select to authenticated using (
  public.current_design_flow_role() = 'designer'
  or (public.current_design_flow_role() = 'sv' and exists (
    select 1 from public.requests r where r.id = design_files.request_id and (
      r.requested_by = auth.uid() or public.sv_can_view_request(r.requester, r.brand)
    )
  ))
);

drop policy if exists "staff can read design flow files" on storage.objects;
create policy "staff can read design flow files" on storage.objects for select to authenticated using (
  bucket_id = 'design-flow-files' and (
    public.current_design_flow_role() = 'designer'
    or (public.current_design_flow_role() = 'sv' and exists (
      select 1 from public.requests r where r.id = (storage.foldername(name))[1] and (
        r.requested_by = auth.uid() or public.sv_can_view_request(r.requester, r.brand)
      )
    ))
  )
);

drop policy if exists "sv reads shared task notes" on public.task_notes;
create policy "sv reads shared task notes" on public.task_notes for select to authenticated using (
  public.current_design_flow_role() = 'sv'
  and note_type in ('sv_shared','additional')
  and exists (select 1 from public.tasks t join public.requests r on r.id = t.request_id
    where t.id = task_notes.task_id and (
      r.requested_by = auth.uid() or public.sv_can_view_request(r.requester, r.brand)
    ))
);

notify pgrst, 'reload schema';
commit;
