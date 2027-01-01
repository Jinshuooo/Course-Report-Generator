// ============================================================
// Edge Function: summarize-teacher-prompt
// 学习器：对比「初稿 vs 老师终稿」，把稳定习惯合并进该老师的个性化规则库。
//
// 两种调用方式：
//   1) 老师点「复制」→ 前端带着用户 JWT 调 { reportId, basePromptVersion }
//      → 立刻返回 202，学习用 EdgeRuntime.waitUntil 在后台跑，不打断老师
//   2) pg_cron 定时调（header: x-cron-secret）→ { scope: 'pending' | 'consolidate' }
//      pending     = 每日增量：处理所有 included_in_summary = false 的已确认报告
//      consolidate = 每周整合：无新样本也做一遍合并去重/删过时/压篇幅
//
// 部署：
//   supabase functions deploy summarize-teacher-prompt --no-verify-jwt
// Secrets：
//   CRON_SECRET          与 pg_cron 请求头里的值一致
//   DEEPSEEK_API_KEY     可选：老师没配 key 时回退使用的平台 key
//   DEEPSEEK_MODEL       可选：默认 deepseek-v4-flash
//   LEARN_MAX_SAMPLES    可选：单次最多消费几份报告，默认 4
// ============================================================
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { LEARNER_SYSTEM_PROMPT } from '../_shared/learnerPrompt.ts';
import {
  applyLearnedRules,
  estimateTokens,
  isMeaningfulEdit,
  renderPersonalization,
  type LearnedRule,
  type PersonalRule,
} from '../_shared/promptRules.ts';

declare const EdgeRuntime:
  | { waitUntil: (promise: Promise<unknown>) => void }
  | undefined;

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const CRON_SECRET = Deno.env.get('CRON_SECRET') ?? '';
const PLATFORM_DEEPSEEK_KEY = Deno.env.get('DEEPSEEK_API_KEY') ?? '';
const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const DEEPSEEK_MODEL = Deno.env.get('DEEPSEEK_MODEL') ?? 'deepseek-v4-flash';
const MAX_SAMPLES = Math.max(1, Math.min(6, Number(Deno.env.get('LEARN_MAX_SAMPLES') ?? 4)));
// deepseek-v4-flash 的 reasoning token 也计入 max_tokens：设 2000 时推理就吃掉 ~1700，
// 输出 JSON 被截断（finish_reason=length）→ 解析失败。给足预算。
const MAX_TOKENS_OUT = 6000;
const STALE_JOB_MS = 10 * 60 * 1000;
const MAX_TARGETS_PER_RUN = 8;

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

type Mode = 'template' | 'plain';
type Trigger = 'copy' | 'schedule_daily' | 'schedule_weekly' | 'manual';

interface Sample {
  id: string;
  student_name: string;
  subject: string;
  generated_content: string;
  final_content: string;
}

interface RunResult {
  teacherId: string;
  mode: Mode;
  status: 'succeeded' | 'no_change' | 'skipped' | 'failed';
  versionBefore?: number | null;
  versionAfter?: number | null;
  error?: string;
}

// 浏览器直连函数会先发 CORS 预检（OPTIONS）；不处理的话预检拿不到放行头，
// 真正的 POST 根本不会发出（日志里只看到一条 405 OPTIONS）。
const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS },
  });

/** 北京时间（Asia/Shanghai）的 YYYY-MM-DD */
const shanghaiToday = (): string =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());

const isMode = (v: unknown): v is Mode => v === 'template' || v === 'plain';

// ------------------------------------------------------------
// 入口
// ------------------------------------------------------------
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { status: 200, headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;

  // --- 方式 1：定时任务（cron secret） ---
  const cronHeader = req.headers.get('x-cron-secret') ?? '';
  if (CRON_SECRET && cronHeader === CRON_SECRET) {
    const scope = body.scope === 'consolidate' ? 'consolidate' : 'pending';
    const targets = await listTargets(scope);
    const results: RunResult[] = [];
    for (const t of targets.slice(0, MAX_TARGETS_PER_RUN)) {
      results.push(
        await runForTeacher(t.teacher_id, t.mode, scope === 'consolidate' ? 'schedule_weekly' : 'schedule_daily', null, {
          consolidate: scope === 'consolidate',
          basePromptVersion: '',
        }),
      );
    }
    return json({ ok: true, scope, processed: results.length, results });
  }

  // --- 方式 2：老师点「复制」触发（用户 JWT） ---
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'unauthorized' }, 401);

  const { data: userData, error: userErr } = await admin.auth.getUser(token);
  const user = userData?.user;
  if (userErr || !user) return json({ error: 'unauthorized' }, 401);

  const reportId = typeof body.reportId === 'string' ? body.reportId : '';
  if (!reportId) return json({ error: 'reportId required' }, 400);

  const { data: report } = await admin
    .from('reports')
    .select('id, teacher_id, mode, is_finalized')
    .eq('id', reportId)
    .maybeSingle();

  if (!report || report.teacher_id !== user.id) return json({ error: 'report not found' }, 404);
  if (!report.is_finalized) return json({ error: 'report not finalized' }, 409);
  if (!isMode(report.mode)) return json({ error: 'bad mode' }, 400);

  const basePromptVersion = typeof body.basePromptVersion === 'string' ? body.basePromptVersion : '';
  const run = runForTeacher(report.teacher_id, report.mode, 'copy', reportId, {
    consolidate: false,
    basePromptVersion,
  }).catch((err) => ({ teacherId: report.teacher_id, mode: report.mode, status: 'failed' as const, error: String(err) }));

  // 不占着老师的请求：后台跑完即可
  if (typeof EdgeRuntime !== 'undefined' && typeof EdgeRuntime?.waitUntil === 'function') {
    EdgeRuntime.waitUntil(run.then((r) => console.log('learn done', JSON.stringify(r))));
    return json({ accepted: true }, 202);
  }
  return json(await run);
});

// ------------------------------------------------------------
// 定时任务：找出要处理的 (teacher, mode)
// ------------------------------------------------------------
async function listTargets(scope: 'pending' | 'consolidate'): Promise<Array<{ teacher_id: string; mode: Mode }>> {
  const out = new Map<string, { teacher_id: string; mode: Mode }>();

  if (scope === 'pending') {
    const { data } = await admin
      .from('reports')
      .select('teacher_id, mode')
      .eq('is_finalized', true)
      .eq('included_in_summary', false)
      .limit(200);
    for (const row of data ?? []) {
      if (isMode(row.mode)) out.set(`${row.teacher_id}:${row.mode}`, { teacher_id: row.teacher_id, mode: row.mode });
    }
  } else {
    const { data } = await admin
      .from('teacher_prompt_versions')
      .select('teacher_id, mode')
      .eq('status', 'active')
      .limit(200);
    for (const row of data ?? []) {
      if (isMode(row.mode)) out.set(`${row.teacher_id}:${row.mode}`, { teacher_id: row.teacher_id, mode: row.mode });
    }
  }

  return [...out.values()];
}

// ------------------------------------------------------------
// 单个 (teacher, mode) 的完整学习流程
// ------------------------------------------------------------
async function runForTeacher(
  teacherId: string,
  mode: Mode,
  trigger: Trigger,
  triggerReportId: string | null,
  opts: { consolidate: boolean; basePromptVersion: string },
): Promise<RunResult> {
  // 0) 回收僵死任务（函数被平台杀掉会留下 running）
  await admin
    .from('prompt_summary_jobs')
    .update({ status: 'failed', error: 'stale job reclaimed', finished_at: new Date().toISOString() })
    .eq('teacher_id', teacherId)
    .eq('mode', mode)
    .eq('status', 'running')
    .lt('started_at', new Date(Date.now() - STALE_JOB_MS).toISOString());

  // 1) 抢锁：部分唯一索引保证同一 (teacher, mode) 只有一个 running
  const { data: job, error: jobErr } = await admin
    .from('prompt_summary_jobs')
    .insert({ teacher_id: teacherId, mode, trigger, trigger_report_id: triggerReportId, status: 'running' })
    .select('*')
    .single();

  if (jobErr || !job) {
    if ((jobErr as { code?: string } | null)?.code === '23505') {
      return { teacherId, mode, status: 'skipped' };
    }
    throw jobErr ?? new Error('failed to create job');
  }

  const finish = async (patch: Record<string, unknown>) => {
    await admin
      .from('prompt_summary_jobs')
      .update({ finished_at: new Date().toISOString(), ...patch })
      .eq('id', job.id);
  };

  // 失败时也要把模型和 token 用量记进 job，方便排查
  let llmUsage: { tokensIn: number; tokensOut: number } | null = null;

  try {
    // 2) 待消费的已确认报告
    const { data: pending, error: pendingErr } = await admin
      .from('reports')
      .select('id, student_name, subject, generated_content, final_content, finalized_at')
      .eq('teacher_id', teacherId)
      .eq('mode', mode)
      .eq('is_finalized', true)
      .eq('included_in_summary', false)
      .order('finalized_at', { ascending: true })
      .limit(MAX_SAMPLES);
    if (pendingErr) throw pendingErr;

    const rows = (pending ?? []) as Sample[];
    const samples = rows.filter((r) => isMeaningfulEdit(r.generated_content, r.final_content));
    const noEditIds = rows.filter((r) => !samples.includes(r)).map((r) => r.id);

    // 没改过就复制的报告没有学习信号：直接标记已消费，不送模型
    if (noEditIds.length > 0) {
      await admin.from('reports').update({ included_in_summary: true, summary_job_id: job.id }).in('id', noEditIds);
    }

    // 3) 当前生效版本 + 设置
    const { data: active } = await admin
      .from('teacher_prompt_versions')
      .select('*')
      .eq('teacher_id', teacherId)
      .eq('mode', mode)
      .eq('status', 'active')
      .maybeSingle();

    const currentRules: PersonalRule[] = Array.isArray(active?.rules) ? (active!.rules as PersonalRule[]) : [];
    const versionBefore: number | null = active?.version ?? null;
    const activeCount = currentRules.filter((r) => r.status === 'active').length;

    const nothingToLearn = samples.length === 0 && !opts.consolidate;
    const nothingToConsolidate = samples.length === 0 && opts.consolidate && activeCount === 0;
    if (nothingToLearn || nothingToConsolidate) {
      await finish({
        status: 'no_change',
        report_ids: noEditIds,
        prompt_version_before: versionBefore,
        prompt_version_after: versionBefore,
      });
      return { teacherId, mode, status: 'no_change', versionBefore, versionAfter: versionBefore };
    }

    const { data: settings } = await admin
      .from('teacher_prompt_settings')
      .select('manual_note')
      .eq('teacher_id', teacherId)
      .eq('mode', mode)
      .maybeSingle();
    const manualNote = typeof settings?.manual_note === 'string' ? settings.manual_note : '';

    // 4) DeepSeek Key：优先老师自己的，缺失回退平台 key
    const { data: us } = await admin.from('user_settings').select('api_key').eq('user_id', teacherId).maybeSingle();
    const apiKey = (us?.api_key ?? '').trim() || PLATFORM_DEEPSEEK_KEY.trim();
    if (!apiKey) throw new Error('no DeepSeek API key for teacher');

    // 5) 调学习器
    const consolidateOnly = opts.consolidate && samples.length === 0;
    const payload = buildLearnerInput({ consolidateOnly, currentRules, manualNote, samples });
    const llm = await callLearner(apiKey, payload);
    llmUsage = { tokensIn: llm.tokensIn, tokensOut: llm.tokensOut };
    const parsed = parseLearnerJson(llm.content);

    // 安全闸：模型返回空规则集但库里原本有生效规则 → 拒绝（不把规则库清空）
    if (parsed.rules.length === 0 && activeCount > 0) {
      throw new Error('learner returned empty rule set; rejected');
    }

    const today = shanghaiToday();
    const merged = applyLearnedRules(currentRules, parsed.rules, today);
    const rendered = renderPersonalization(merged);

    let versionAfter: number | null = versionBefore;
    // 规则库有变化就存新版本（含 candidate）—— 候选规则必须留档，下一次样本才能累计证据转正；
    // 只看 rendered 是否变化的话，全是 candidate 时 rendered 为空，候选会丢。
    const rulesChanged = JSON.stringify(merged) !== JSON.stringify(currentRules);
    if (rulesChanged) {
      const basePromptVersion =
        opts.basePromptVersion || (await resolveBasePromptVersion(teacherId, active?.base_prompt_version));
      const { data: newVersion, error: applyErr } = await admin.rpc('apply_teacher_prompt_version', {
        p_teacher_id: teacherId,
        p_mode: mode,
        p_rules: merged,
        p_rendered: rendered,
        p_rule_count: merged.filter((r) => r.status === 'active').length,
        p_char_count: rendered.length,
        p_est_tokens: estimateTokens(rendered),
        p_base_prompt_version: basePromptVersion,
        p_source: consolidateOnly ? 'consolidation' : 'summary',
        p_change_summary: (parsed.change_summary || '').slice(0, 500),
        p_job_id: job.id,
      });
      if (applyErr) throw applyErr;
      versionAfter = (newVersion as { version?: number } | null)?.version ?? versionBefore;
    }

    // 6) 标记样本已参与总结
    if (samples.length > 0) {
      const ids = samples.map((s) => s.id);
      await admin.from('reports').update({ included_in_summary: true, summary_job_id: job.id }).in('id', ids);
      await admin.from('report_revisions').update({ included_in_summary: true, summary_job_id: job.id }).in('report_id', ids);
    }

    const status = versionAfter !== versionBefore ? 'succeeded' : 'no_change';
    await finish({
      status,
      report_ids: [...noEditIds, ...samples.map((s) => s.id)],
      prompt_version_before: versionBefore,
      prompt_version_after: versionAfter,
      model: DEEPSEEK_MODEL,
      tokens_in: llm.tokensIn,
      tokens_out: llm.tokensOut,
    });
    return { teacherId, mode, status, versionBefore, versionAfter };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finish({
      status: 'failed',
      error: message.slice(0, 1000),
      ...(llmUsage ? { model: DEEPSEEK_MODEL, tokens_in: llmUsage.tokensIn, tokens_out: llmUsage.tokensOut } : {}),
    });
    return { teacherId, mode, status: 'failed', error: message };
  }
}

/** 默认提示词版本：优先取本次请求带上来的，其次该老师最近一份报告记录的 */
async function resolveBasePromptVersion(teacherId: string, fallback: unknown): Promise<string> {
  if (typeof fallback === 'string' && fallback) return fallback;
  const { data } = await admin
    .from('reports')
    .select('base_prompt_version')
    .eq('teacher_id', teacherId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data?.base_prompt_version as string | undefined) ?? '';
}

// ------------------------------------------------------------
// 学习器输入拼装
// ------------------------------------------------------------
function buildLearnerInput(opts: {
  consolidateOnly: boolean;
  currentRules: PersonalRule[];
  manualNote: string;
  samples: Sample[];
}): string {
  const parts: string[] = [];

  parts.push(`【任务】${opts.consolidateOnly ? '定期整合' : '增量学习'}`);
  parts.push(`【当前规则库】\n${JSON.stringify(opts.currentRules)}`);
  parts.push(`【老师手写偏好】\n${opts.manualNote.trim() || '（无）'}`);

  if (opts.samples.length === 0) {
    parts.push('【本次样本】\n（无）');
  } else {
    const blocks = opts.samples.map((s, i) =>
      [
        `### 样本 ${i + 1}（report_id: ${s.id}，学生: ${s.student_name || '未填'}，科目: ${s.subject || '未填'}）`,
        '[初稿]',
        s.generated_content,
        '[终稿]',
        s.final_content,
      ].join('\n'),
    );
    parts.push(`【本次样本】（共 ${opts.samples.length} 份，按时间升序）\n${blocks.join('\n\n')}`);
  }

  return parts.join('\n\n');
}

// ------------------------------------------------------------
// DeepSeek 调用与解析
// ------------------------------------------------------------
async function callLearner(
  apiKey: string,
  userContent: string,
): Promise<{ content: string; tokensIn: number; tokensOut: number }> {
  const res = await fetch(DEEPSEEK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: DEEPSEEK_MODEL,
      messages: [
        { role: 'system', content: LEARNER_SYSTEM_PROMPT },
        { role: 'user', content: userContent },
      ],
      response_format: { type: 'json_object' },
      temperature: 0.2,
      max_tokens: MAX_TOKENS_OUT,
      stream: false,
    }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`DeepSeek ${res.status}: ${text.slice(0, 300)}`);
  }

  const data = await res.json();
  const choice = data?.choices?.[0];
  const content = choice?.message?.content;
  if (choice?.finish_reason === 'length') {
    throw new Error(
      `DeepSeek output truncated: finish_reason=length, completion_tokens=${data?.usage?.completion_tokens ?? '?'} ` +
        `(max_tokens=${MAX_TOKENS_OUT}, reasoning_tokens=${data?.usage?.completion_tokens_details?.reasoning_tokens ?? '?'})`,
    );
  }
  if (typeof content !== 'string') throw new Error('DeepSeek returned no content');

  return {
    content,
    tokensIn: Number(data?.usage?.prompt_tokens) || 0,
    tokensOut: Number(data?.usage?.completion_tokens) || 0,
  };
}

function parseLearnerJson(raw: string): { rules: LearnedRule[]; change_summary: string } {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const text = fenced ? fenced[1] : raw;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('learner output is not JSON');

  let obj: unknown;
  try {
    obj = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new Error('learner output JSON parse failed');
  }

  const o = obj as { rules?: unknown; change_summary?: unknown };
  if (!o || !Array.isArray(o.rules)) throw new Error('learner output missing rules[]');

  return {
    rules: o.rules as LearnedRule[],
    change_summary: typeof o.change_summary === 'string' ? o.change_summary : '',
  };
}
