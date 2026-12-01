-- Store quantity choices per size while keeping the existing legacy fields intact.
alter table public.master_items
  add column if not exists size_quantity_options jsonb;

comment on column public.master_items.size_quantity_options is
  'Optional per-size quantity rules: [{"size":"A2","quantities":[5,10,20]}]. Legacy quantity_options and size_options remain available.';
