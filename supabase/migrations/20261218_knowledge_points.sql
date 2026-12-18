create table if not exists public.knowledge_points (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  subject text not null,
  name text not null,
  usage_count integer not null default 0,
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  unique (user_id, subject, name)
);

create index if not exists knowledge_points_user_subject_idx on public.knowledge_points (user_id, subject);

alter table public.knowledge_points enable row level security;

drop policy if exists "Users can view their own knowledge points" on public.knowledge_points;
create policy "Users can view their own knowledge points" on public.knowledge_points for select using (auth.uid() = user_id);
drop policy if exists "Users can insert their own knowledge points" on public.knowledge_points;
create policy "Users can insert their own knowledge points" on public.knowledge_points for insert with check (auth.uid() = user_id);
drop policy if exists "Users can update their own knowledge points" on public.knowledge_points;
create policy "Users can update their own knowledge points" on public.knowledge_points for update using (auth.uid() = user_id);
drop policy if exists "Users can delete their own knowledge points" on public.knowledge_points;
create policy "Users can delete their own knowledge points" on public.knowledge_points for delete using (auth.uid() = user_id);
