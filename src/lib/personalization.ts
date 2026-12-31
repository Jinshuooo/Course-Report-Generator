import type { ReportMode } from './deepseek';
import { supabase } from './supabase';

/** 默认系统提示词版本：默认提示词正文一改就要同步改这里 */
export const PROMPT_BASE_VERSION = '2026-12-27.1';

export type RuleCategory = 'tone' | 'wording' | 'structure' | 'detail' | 'avoid';

export interface PersonalRule {
  id: string;
  category: RuleCategory;
  text: string;
  /** 累计支持这条规则的样本数 */
  evidence: number;
  /** 0~1 */
  confidence: number;
  status: 'active' | 'candidate';
  first_seen: string;
  last_confirmed: string;
}

export interface ActivePersonalization {
  version: number | null;
  rendered: string;
  rules: PersonalRule[];
  manualNote: string;
  enabled: boolean;
}

/** 与 supabase/functions/_shared/promptRules.ts 保持完全一致 */
export const CATEGORY_ORDER: RuleCategory[] = ['tone', 'wording', 'structure', 'detail', 'avoid'];

export const CATEGORY_LABEL: Record<RuleCategory, string> = {
  tone: '语气',
  wording: '措辞用词',
  structure: '结构安排',
  detail: '详略取舍',
  avoid: '避免',
};

/** 候选规则转正所需的最少样本数（展示用） */
export const PROMOTE_EVIDENCE = 2;

/** 个性化块的开头：标题 + 优先级声明。优先级声明是「不覆盖默认提示词」的第一道闸。 */
export const PERSONALIZATION_HEADER = [
  '# 六、老师个人表达偏好（系统从该老师历次改稿中总结，只调整表达方式）',
  '',
  '> 本节只影响措辞、句式与行文习惯。与上文任何任务目标、输出格式、知识点规则、事实与质量约束冲突时，一律以上文为准；无法执行的规则直接忽略。',
].join('\n');

export const PERSONALIZATION_MANUAL_HEADER = '### 老师本人补充';

const emptyPersonalization = (): ActivePersonalization => ({
  version: null,
  rendered: '',
  rules: [],
  manualNote: '',
  enabled: false,
});

/**
 * 读取当前登录老师在指定模式下生效的个性化配置。
 * 未登录 / 游客 / 后端表尚未部署（PGRST205、404 等）时只 warn，返回空配置。
 */
export const fetchActivePersonalization = async (mode: ReportMode): Promise<ActivePersonalization> => {
  try {
    const {
      data: { session },
      error: authError,
    } = await supabase.auth.getSession();

    if (authError) {
      console.warn('fetchActivePersonalization: session read failed', authError);
      return emptyPersonalization();
    }
    if (!session?.user) return emptyPersonalization();

    const [ver, st] = await Promise.all([
      supabase
        .from('teacher_prompt_versions')
        .select('version, rendered, rules')
        .eq('mode', mode)
        .eq('status', 'active')
        .maybeSingle(),
      supabase
        .from('teacher_prompt_settings')
        .select('enabled, manual_note')
        .eq('mode', mode)
        .maybeSingle(),
    ]);

    if (ver.error) console.warn('fetchActivePersonalization: version read failed', ver.error);
    if (st.error) console.warn('fetchActivePersonalization: settings read failed', st.error);

    return {
      version: typeof ver.data?.version === 'number' ? ver.data.version : null,
      rendered: typeof ver.data?.rendered === 'string' ? ver.data.rendered : '',
      rules: Array.isArray(ver.data?.rules) ? (ver.data.rules as PersonalRule[]) : [],
      manualNote: typeof st.data?.manual_note === 'string' ? st.data.manual_note : '',
      enabled: st.error ? false : (st.data?.enabled ?? true),
    };
  } catch (err) {
    console.warn('fetchActivePersonalization failed', err);
    return emptyPersonalization();
  }
};

/** 把生效规则渲染成拼进 system prompt 的 Markdown（候选不渲染） */
export const renderPersonalization = (rules: PersonalRule[]): string => {
  const active = rules.filter((r) => r.status === 'active');
  if (active.length === 0) return '';
  const lines: string[] = [PERSONALIZATION_HEADER];
  for (const cat of CATEGORY_ORDER) {
    const items = active.filter((r) => r.category === cat);
    if (items.length === 0) continue;
    lines.push('', `## ${CATEGORY_LABEL[cat]}`);
    for (const r of items) lines.push(`- ${r.text}`);
  }
  return lines.join('\n');
};

/** 个性化块 = 渲染后的规则 + 老师手写补充（手写补充原样附加，永不被自动改写） */
export const buildPersonalizationBlock = (rendered: string, manualNote: string): string => {
  const rulesPart = rendered.trim();
  const note = manualNote.trim();
  if (!rulesPart && !note) return '';
  const parts: string[] = [rulesPart || PERSONALIZATION_HEADER];
  if (note) parts.push(`${PERSONALIZATION_MANUAL_HEADER}\n- ${note.replace(/\n+/g, '\n- ')}`);
  return parts.join('\n\n');
};

/** 最终 system prompt：默认（只读）在前，个性化块在后；没有个性化内容时原样返回默认 */
export const assembleSystemPrompt = (basePrompt: string, rendered: string, manualNote: string): string => {
  const block = buildPersonalizationBlock(rendered, manualNote);
  return block ? `${basePrompt}\n\n${block}` : basePrompt;
};
