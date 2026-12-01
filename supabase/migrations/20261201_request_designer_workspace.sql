-- Safe, additive fields for the designer request workspace.
alter table public.requests add column if not exists completed_at date;
alter table public.requests add column if not exists designer_memos jsonb not null default '[]'::jsonb;
alter table public.requests add column if not exists review_done jsonb not null default '{}'::jsonb;
