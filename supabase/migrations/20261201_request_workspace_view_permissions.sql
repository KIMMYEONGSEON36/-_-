-- Grant the source-table reads required by the role-filtered views to the view owners only.
-- Authenticated and anon users remain unable to select raw request financial or price cost columns.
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
notify pgrst, 'reload schema';
