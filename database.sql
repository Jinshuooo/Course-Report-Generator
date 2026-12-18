-- ==========================================
-- Supabase Database Schema
-- 用于「课堂反馈系统」开源部署
-- ==========================================

-- 1. 创建 user_settings 表
-- 此表用于在云端持久化存储用户的 DeepSeek API Key
CREATE TABLE IF NOT EXISTS public.user_settings (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL UNIQUE,
  api_key text NOT NULL,
  created_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL,
  updated_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 2. 启用行级安全策略 (RLS)
-- 这是保证数据不外泄的关键配置
ALTER TABLE public.user_settings ENABLE ROW LEVEL SECURITY;

-- 3. 创建访问策略
-- 允许用户仅能查看自己的 API Key
CREATE POLICY "Users can view their own settings"
  ON public.user_settings
  FOR SELECT
  USING ( auth.uid() = user_id );

-- 允许用户仅能插入自己的 API Key
CREATE POLICY "Users can insert their own settings"
  ON public.user_settings
  FOR INSERT
  WITH CHECK ( auth.uid() = user_id );

-- 允许用户更新自己的 API Key
CREATE POLICY "Users can update their own settings"
  ON public.user_settings
  FOR UPDATE
  USING ( auth.uid() = user_id );

-- ==========================================
-- 4. 创建 user_data 表 (用于下拉表单同步)
-- ==========================================
CREATE TABLE IF NOT EXISTS public.user_data (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  key text NOT NULL,
  value jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL,
  updated_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL,
  UNIQUE(user_id, key)
);

ALTER TABLE public.user_data ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view their own data"
  ON public.user_data FOR SELECT USING ( auth.uid() = user_id );

CREATE POLICY "Users can insert their own data"
  ON public.user_data FOR INSERT WITH CHECK ( auth.uid() = user_id );

CREATE POLICY "Users can update their own data"
  ON public.user_data FOR UPDATE USING ( auth.uid() = user_id );

-- ==========================================
-- 5. 创建 user_api_usage 表 (用于API用量同步)
-- ==========================================
CREATE TABLE IF NOT EXISTS public.user_api_usage (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
  prompt_tokens integer NOT NULL,
  completion_tokens integer NOT NULL,
  created_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL
);

ALTER TABLE public.user_api_usage ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view their own usage"
  ON public.user_api_usage FOR SELECT USING ( auth.uid() = user_id );

CREATE POLICY "Users can insert their own usage"
  ON public.user_api_usage FOR INSERT WITH CHECK ( auth.uid() = user_id );

-- ==========================================
-- 6. 创建 knowledge_points 表 (用于科目知识点词表)
-- ==========================================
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
