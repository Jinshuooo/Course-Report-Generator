-- ============================================================
-- 教师个性化自适应升级（v1.4.0）
-- 表：prompt_summary_jobs / reports / report_revisions /
--     teacher_prompt_versions / teacher_prompt_settings
-- 函数：confirm_report / save_report_draft / save_teacher_personalization /
--       rollback_teacher_prompt / apply_teacher_prompt_version
-- 在 Supabase SQL Editor 整段执行即可（幂等，可重复执行）
-- ============================================================

-- ------------------------------------------------------------
-- 1. prompt_summary_jobs：学习任务日志（幂等锁 + 可追踪 + 成本）
-- ------------------------------------------------------------
create table if not exists public.prompt_summary_jobs (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references auth.users(id) on delete cascade,
  mode text not null check (mode in ('template', 'plain')),
  trigger text not null check (trigger in ('copy', 'schedule_daily', 'schedule_weekly', 'manual')),
  trigger_report_id uuid,
  report_ids uuid[] not null default '{}',
  status text not null default 'running' check (status in ('running', 'succeeded', 'no_change', 'failed', 'skipped')),
  prompt_version_before integer,
  prompt_version_after integer,
  model text not null default '',
  tokens_in integer not null default 0,
  tokens_out integer not null default 0,
  error text not null default '',
  created_at timestamptz not null default now(),
  started_at timestamptz not null default now(),
  finished_at timestamptz
);

-- 同一 (teacher, mode) 同时只允许一个 running：既是幂等锁，也防重复总结
create unique index if not exists prompt_summary_jobs_one_running_idx
  on public.prompt_summary_jobs (teacher_id, mode) where status = 'running';
create index if not exists prompt_summary_jobs_teacher_idx
  on public.prompt_summary_jobs (teacher_id, created_at desc);

-- ------------------------------------------------------------
-- 2. reports：一份课堂报告一行
--    generated_content = AI 初稿（老师第一次看到的完整文本）
--    current_content   = 编辑区草稿（自动保存）
--    final_content     = 最近一次点「复制」确认的终稿
--    version           = 确认版本号（初稿=1，每次确认且内容变化 +1）
-- ------------------------------------------------------------
create table if not exists public.reports (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  mode text not null check (mode in ('template', 'plain')),
  student_name text not null default '',
  subject text not null default '',
  teacher_label text not null default '',
  class_time text not null default '',
  homework text not null default '',
  material text not null default '',
  knowledge_points jsonb not null default '[]'::jsonb,
  generated_content text not null,
  ai_body text not null default '',
  current_content text not null default '',
  final_content text not null default '',
  version integer not null default 1,
  is_finalized boolean not null default false,
  finalized_at timestamptz,
  copied_at timestamptz,
  base_prompt_version text not null default '',
  personalization_version integer,
  personalization_snapshot text not null default '',
  included_in_summary boolean not null default false,
  summary_job_id uuid references public.prompt_summary_jobs(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists reports_teacher_created_idx on public.reports (teacher_id, created_at desc);
create index if not exists reports_teacher_finalized_idx on public.reports (teacher_id, finalized_at desc) where is_finalized;
create index if not exists reports_pending_summary_idx on public.reports (teacher_id, mode, finalized_at)
  where is_finalized and not included_in_summary;

-- 客户端 insert 时由触发器强制初值，避免伪造 included_in_summary / version
create or replace function public.reports_before_insert()
returns trigger
language plpgsql
as $$
begin
  new.version := 1;
  new.is_finalized := false;
  new.final_content := '';
  new.finalized_at := null;
  new.copied_at := null;
  new.included_in_summary := false;
  new.summary_job_id := null;
  new.current_content := coalesce(nullif(new.current_content, ''), new.generated_content);
  new.created_at := now();
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists reports_before_insert_trg on public.reports;
create trigger reports_before_insert_trg
  before insert on public.reports
  for each row execute function public.reports_before_insert();

-- ------------------------------------------------------------
-- 3. report_revisions：每次「确认」产生一个版本（编辑前后内容 + 是否已参与总结）
-- ------------------------------------------------------------
create table if not exists public.report_revisions (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references public.reports(id) on delete cascade,
  teacher_id uuid not null references auth.users(id) on delete cascade,
  version integer not null,
  content_before text not null,
  content_after text not null,
  change_source text not null default 'confirm' check (change_source in ('confirm', 'manual')),
  included_in_summary boolean not null default false,
  summary_job_id uuid references public.prompt_summary_jobs(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (report_id, version)
);

create index if not exists report_revisions_teacher_idx on public.report_revisions (teacher_id, created_at desc);
create index if not exists report_revisions_pending_idx on public.report_revisions (report_id) where not included_in_summary;

-- ------------------------------------------------------------
-- 4. teacher_prompt_versions：个性化提示词版本（只增不改；active 每个 (teacher, mode) 只有一个）
-- ------------------------------------------------------------
create table if not exists public.teacher_prompt_versions (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references auth.users(id) on delete cascade,
  mode text not null check (mode in ('template', 'plain')),
  version integer not null,
  status text not null default 'active' check (status in ('active', 'superseded')),
  rules jsonb not null default '[]'::jsonb,
  rendered text not null default '',
  rule_count integer not null default 0,
  char_count integer not null default 0,
  est_tokens integer not null default 0,
  base_prompt_version text not null default '',
  parent_version integer,
  source text not null default 'summary' check (source in ('summary', 'consolidation', 'manual', 'rollback')),
  change_summary text not null default '',
  job_id uuid references public.prompt_summary_jobs(id) on delete set null,
  created_by uuid,
  created_at timestamptz not null default now(),
  unique (teacher_id, mode, version)
);

create unique index if not exists teacher_prompt_one_active_idx
  on public.teacher_prompt_versions (teacher_id, mode) where status = 'active';
create index if not exists teacher_prompt_versions_teacher_idx
  on public.teacher_prompt_versions (teacher_id, mode, version desc);

-- ------------------------------------------------------------
-- 5. teacher_prompt_settings：个性化开关 + 老师手写补充（≤300 字，原样附加，不被自动改写）
-- ------------------------------------------------------------
create table if not exists public.teacher_prompt_settings (
  teacher_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  mode text not null check (mode in ('template', 'plain')),
  enabled boolean not null default true,
  manual_note text not null default '' check (char_length(manual_note) <= 300),
  updated_at timestamptz not null default now(),
  primary key (teacher_id, mode)
);

-- ============================================================
-- RLS
-- ============================================================
alter table public.reports enable row level security;
alter table public.report_revisions enable row level security;
alter table public.teacher_prompt_versions enable row level security;
alter table public.teacher_prompt_settings enable row level security;
alter table public.prompt_summary_jobs enable row level security;

-- reports：本人可查、可新建；不开放直接 update（草稿/确认/学习标记各走各自的函数）
drop policy if exists "reports_select_own" on public.reports;
create policy "reports_select_own" on public.reports for select using (auth.uid() = teacher_id);
drop policy if exists "reports_insert_own" on public.reports;
create policy "reports_insert_own" on public.reports for insert with check (auth.uid() = teacher_id);

-- report_revisions：只读自己的（写入只经 confirm_report / service_role）
drop policy if exists "report_revisions_select_own" on public.report_revisions;
create policy "report_revisions_select_own" on public.report_revisions for select using (auth.uid() = teacher_id);

-- teacher_prompt_versions：只读自己的（写入只经 RPC / service_role）
drop policy if exists "teacher_prompt_versions_select_own" on public.teacher_prompt_versions;
create policy "teacher_prompt_versions_select_own" on public.teacher_prompt_versions
  for select using (auth.uid() = teacher_id);

-- teacher_prompt_settings：本人可读写自己的开关与手写补充
drop policy if exists "teacher_prompt_settings_select_own" on public.teacher_prompt_settings;
create policy "teacher_prompt_settings_select_own" on public.teacher_prompt_settings for select using (auth.uid() = teacher_id);
drop policy if exists "teacher_prompt_settings_insert_own" on public.teacher_prompt_settings;
create policy "teacher_prompt_settings_insert_own" on public.teacher_prompt_settings for insert with check (auth.uid() = teacher_id);
drop policy if exists "teacher_prompt_settings_update_own" on public.teacher_prompt_settings;
create policy "teacher_prompt_settings_update_own" on public.teacher_prompt_settings for update using (auth.uid() = teacher_id) with check (auth.uid() = teacher_id);

-- prompt_summary_jobs：只读自己的（写入由 Edge Function service_role 完成）
drop policy if exists "prompt_summary_jobs_select_own" on public.prompt_summary_jobs;
create policy "prompt_summary_jobs_select_own" on public.prompt_summary_jobs for select using (auth.uid() = teacher_id);

-- ============================================================
-- RPC
-- ============================================================

-- 1) 草稿自动保存：只动 current_content
create or replace function public.save_report_draft(p_report_id uuid, p_content text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.reports
     set current_content = coalesce(p_content, ''),
         updated_at = now()
   where id = p_report_id
     and teacher_id = auth.uid();
  if not found then
    raise exception 'report not found' using errcode = 'P0002';
  end if;
end;
$$;

-- 2) 老师点「复制」：确认终稿 → version+1 → 写一条 revision（编辑前后内容）
create or replace function public.confirm_report(p_report_id uuid, p_content text)
returns public.reports
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  r public.reports;
  v_next integer;
  v_before text;
  v_content text := coalesce(p_content, '');
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '28000';
  end if;

  select * into r from public.reports
   where id = p_report_id and teacher_id = v_uid
   for update;
  if not found then
    raise exception 'report not found' using errcode = 'P0002';
  end if;

  -- 重复复制同一内容：只刷新 copied_at，不产生新版本
  if r.is_finalized and r.final_content = v_content then
    update public.reports set copied_at = now(), updated_at = now()
     where id = r.id returning * into r;
    return r;
  end if;

  v_next := r.version + 1;
  v_before := case when r.is_finalized then r.final_content else r.generated_content end;

  update public.reports
     set current_content = v_content,
         final_content = v_content,
         version = v_next,
         is_finalized = true,
         finalized_at = now(),
         copied_at = now(),
         included_in_summary = false,
         updated_at = now()
   where id = r.id
  returning * into r;

  insert into public.report_revisions
    (report_id, teacher_id, version, content_before, content_after, change_source, included_in_summary)
  values
    (r.id, r.teacher_id, v_next, v_before, v_content, 'confirm', false);

  return r;
end;
$$;

-- 3) 老师手动删/停用规则（个性化面板）：保存一份新版本，source = manual
create or replace function public.save_teacher_personalization(
  p_mode text,
  p_rules jsonb,
  p_rendered text,
  p_change_summary text default ''
)
returns public.teacher_prompt_versions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_prev public.teacher_prompt_versions;
  v_next integer;
  v_new public.teacher_prompt_versions;
  v_active integer;
  v_chars integer := char_length(coalesce(p_rendered, ''));
begin
  if v_uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if p_mode not in ('template', 'plain') then raise exception 'bad mode'; end if;
  if p_rules is null or jsonb_typeof(p_rules) <> 'array' then raise exception 'rules must be a json array'; end if;
  if jsonb_array_length(p_rules) > 20 then raise exception 'too many rules'; end if;
  if v_chars > 640 then raise exception 'rendered personalization too long'; end if;

  select count(*) into v_active
    from jsonb_array_elements(p_rules) e
   where e->>'status' = 'active';
  if v_active > 12 then raise exception 'too many active rules'; end if;

  select * into v_prev from public.teacher_prompt_versions
   where teacher_id = v_uid and mode = p_mode and status = 'active';

  select coalesce(max(version), 0) + 1 into v_next
    from public.teacher_prompt_versions where teacher_id = v_uid and mode = p_mode;

  update public.teacher_prompt_versions set status = 'superseded'
   where teacher_id = v_uid and mode = p_mode and status = 'active';

  insert into public.teacher_prompt_versions
    (teacher_id, mode, version, status, rules, rendered, rule_count, char_count, est_tokens,
     base_prompt_version, parent_version, source, change_summary, created_by)
  values
    (v_uid, p_mode, v_next, 'active', p_rules, coalesce(p_rendered, ''), v_active, v_chars, v_chars,
     coalesce(v_prev.base_prompt_version, ''), v_prev.version, 'manual', coalesce(p_change_summary, ''), v_uid)
  returning * into v_new;

  return v_new;
end;
$$;

-- 4) 回滚：复制历史版本的规则，追加一个新版本（历史只增不改）
create or replace function public.rollback_teacher_prompt(p_mode text, p_to_version integer)
returns public.teacher_prompt_versions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_target public.teacher_prompt_versions;
  v_cur public.teacher_prompt_versions;
  v_next integer;
  v_new public.teacher_prompt_versions;
begin
  if v_uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;

  select * into v_target from public.teacher_prompt_versions
   where teacher_id = v_uid and mode = p_mode and version = p_to_version;
  if not found then raise exception 'version not found' using errcode = 'P0002'; end if;

  select * into v_cur from public.teacher_prompt_versions
   where teacher_id = v_uid and mode = p_mode and status = 'active';
  if v_cur.id is not null and v_cur.version = p_to_version then
    return v_cur;  -- 已经生效，直接返回
  end if;

  select coalesce(max(version), 0) + 1 into v_next
    from public.teacher_prompt_versions where teacher_id = v_uid and mode = p_mode;

  update public.teacher_prompt_versions set status = 'superseded'
   where teacher_id = v_uid and mode = p_mode and status = 'active';

  insert into public.teacher_prompt_versions
    (teacher_id, mode, version, status, rules, rendered, rule_count, char_count, est_tokens,
     base_prompt_version, parent_version, source, change_summary, created_by)
  values
    (v_uid, p_mode, v_next, 'active', v_target.rules, v_target.rendered, v_target.rule_count,
     v_target.char_count, v_target.est_tokens, v_target.base_prompt_version, v_cur.version,
     'rollback', format('回滚到 v%s', p_to_version), v_uid)
  returning * into v_new;

  return v_new;
end;
$$;

-- 5) 学习器发布新版本（仅 service_role 可调；原子地 supersede 旧的 + 插入新的 active）
create or replace function public.apply_teacher_prompt_version(
  p_teacher_id uuid,
  p_mode text,
  p_rules jsonb,
  p_rendered text,
  p_rule_count integer,
  p_char_count integer,
  p_est_tokens integer,
  p_base_prompt_version text,
  p_source text,
  p_change_summary text,
  p_job_id uuid default null
)
returns public.teacher_prompt_versions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_prev integer;
  v_next integer;
  v_new public.teacher_prompt_versions;
begin
  select version into v_prev from public.teacher_prompt_versions
   where teacher_id = p_teacher_id and mode = p_mode and status = 'active';

  select coalesce(max(version), 0) + 1 into v_next
    from public.teacher_prompt_versions where teacher_id = p_teacher_id and mode = p_mode;

  update public.teacher_prompt_versions set status = 'superseded'
   where teacher_id = p_teacher_id and mode = p_mode and status = 'active';

  insert into public.teacher_prompt_versions
    (teacher_id, mode, version, status, rules, rendered, rule_count, char_count, est_tokens,
     base_prompt_version, parent_version, source, change_summary, job_id)
  values
    (p_teacher_id, p_mode, v_next, 'active', p_rules, coalesce(p_rendered, ''), p_rule_count,
     p_char_count, p_est_tokens, coalesce(p_base_prompt_version, ''), v_prev,
     coalesce(p_source, 'summary'), coalesce(p_change_summary, ''), p_job_id)
  returning * into v_new;

  return v_new;
end;
$$;

-- 权限：认证用户可调 1~4；5 只给 service_role
revoke all on function public.save_report_draft(uuid, text) from public, anon;
revoke all on function public.confirm_report(uuid, text) from public, anon;
revoke all on function public.save_teacher_personalization(text, jsonb, text, text) from public, anon;
revoke all on function public.rollback_teacher_prompt(text, integer) from public, anon;
revoke all on function public.apply_teacher_prompt_version(uuid, text, jsonb, text, integer, integer, integer, text, text, text, uuid) from public, anon, authenticated;

grant execute on function public.save_report_draft(uuid, text) to authenticated;
grant execute on function public.confirm_report(uuid, text) to authenticated;
grant execute on function public.save_teacher_personalization(text, jsonb, text, text) to authenticated;
grant execute on function public.rollback_teacher_prompt(text, integer) to authenticated;
grant execute on function public.apply_teacher_prompt_version(uuid, text, jsonb, text, integer, integer, integer, text, text, text, uuid) to service_role;

-- ============================================================
-- 定时任务（按需在 SQL Editor 里单独执行；先替换 <project-ref> 与 secret）
-- 前置：
--   create extension if not exists pg_cron;
--   create extension if not exists pg_net with schema extensions;
--   select vault.create_secret('<与 Edge Function 的 CRON_SECRET 相同>', 'prompt_cron_secret');
--
-- 每日增量（22:00 UTC = 北京时间次日 06:00）：
-- select cron.schedule('summarize-teacher-prompts-daily', '0 22 * * *', $$
--   select net.http_post(
--     url := 'https://<project-ref>.supabase.co/functions/v1/summarize-teacher-prompt',
--     headers := jsonb_build_object(
--       'Content-Type', 'application/json',
--       'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'prompt_cron_secret')
--     ),
--     body := '{"scope":"pending"}'::jsonb,
--     timeout_milliseconds := 60000
--   );
-- $$);
--
-- 每周整合（周日 20:00 UTC = 北京时间周一 04:00）：
-- select cron.schedule('consolidate-teacher-prompts-weekly', '0 20 * * 0', $$
--   select net.http_post(
--     url := 'https://<project-ref>.supabase.co/functions/v1/summarize-teacher-prompt',
--     headers := jsonb_build_object(
--       'Content-Type', 'application/json',
--       'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'prompt_cron_secret')
--     ),
--     body := '{"scope":"consolidate"}'::jsonb,
--     timeout_milliseconds := 60000
--   );
-- $$);
-- ============================================================
