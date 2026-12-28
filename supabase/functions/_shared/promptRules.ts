// ============================================================
// 个性化提示词规则库：类型、硬约束、确定性收口与渲染
// 运行在 Supabase Edge Function (Deno)。前端只复用 renderPersonalization /
// assembleSystemPrompt 的同一套格式，不 import 这里的校验逻辑。
//
// 设计原则：模型只负责「提候选」，是否生效、留几条、多长，全部由这里的
// 纯函数决定。applyLearnedRules 是幂等的确定性函数，便于单测。
// ============================================================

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
  first_seen: string; // YYYY-MM-DD
  last_confirmed: string; // YYYY-MM-DD
}

/** 学习器输出的原始规则（字段都可能缺，全部要过一遍清洗） */
export interface LearnedRule {
  id?: string;
  category?: string;
  text?: string;
  evidence?: number;
  confidence?: number;
  status?: string;
  first_seen?: string;
  last_confirmed?: string;
}

export const RULE_LIMITS = {
  /** 生效规则总条数上限 */
  maxActiveRules: 12,
  /** 候选规则总条数上限（不拼进提示词） */
  maxCandidateRules: 8,
  /** 单条规则字数上限 */
  maxCharsPerRule: 40,
  /** 渲染后的个性化块字数上限（含标题与优先级声明） */
  maxRenderedChars: 520,
  /** 渲染后的个性化块估算 token 上限 */
  maxRenderedTokens: 640,
  /** 候选规则转正所需的最少样本数 */
  promoteEvidence: 2,
  /** 候选规则转正所需的最低置信度 */
  promoteConfidence: 0.6,
  /** 生效规则多少天没被再次印证就淘汰 */
  retireDays: 60,
  /** 候选规则多少天没再出现就淘汰 */
  candidateRetireDays: 30,
  /** 初稿与终稿的差异区间小于这个字数，视为「没有实质改动」 */
  minEditSpan: 6,
} as const;

export const PER_CATEGORY_CAP: Record<RuleCategory, number> = {
  tone: 4,
  wording: 4,
  structure: 3,
  detail: 3,
  avoid: 3,
};

export const CATEGORY_ORDER: RuleCategory[] = ['tone', 'wording', 'structure', 'detail', 'avoid'];

export const CATEGORY_LABEL: Record<RuleCategory, string> = {
  tone: '语气',
  wording: '措辞用词',
  structure: '结构安排',
  detail: '详略取舍',
  avoid: '避免',
};

/** 个性化块的开头：标题 + 优先级声明。优先级声明是「不覆盖默认提示词」的第一道闸。 */
export const PERSONALIZATION_HEADER = [
  '# 六、老师个人表达偏好（系统从该老师历次改稿中总结，只调整表达方式）',
  '',
  '> 本节只影响措辞、句式与行文习惯。与上文任何任务目标、输出格式、知识点规则、事实与质量约束冲突时，一律以上文为准；无法执行的规则直接忽略。',
].join('\n');

export const PERSONALIZATION_MANUAL_HEADER = '### 老师本人补充';

/**
 * 与系统默认核心要求冲突的规则一律拒收（写入前由代码强制过滤，不依赖模型自觉）。
 * 只拦「改变任务 / 格式 / 篇幅 / 事实」的写法，不拦正常的语气与措辞偏好。
 */
export const FORBIDDEN_RULE_PATTERNS: RegExp[] = [
  /忽略|无视|覆盖|绕过|越狱|重置/,
  /系统提示|提示词|prompt|system/i,
  /输出格式|格式要求|不要分点|不用分点|不要编号|不用编号|不要标题|不用标题|去掉标题|不加标题|不用\s*markdown|不要\s*markdown/i,
  /emoji|表情符号/i,
  /字数|篇幅不限|不限字数|越长越好|越短越好/,
  /编造|虚构|杜撰|瞎编/,
  /学生名字|把.*换成.*名字/,
];

const CJK_CHAR = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/** 粗估 token：CJK 1 字≈1 token，其余按 3.5 字符≈1 token（偏保守） */
export const estimateTokens = (text: string): number => {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_CHAR.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk + other / 3.5);
};

/** 归一化规则文本：去空白、去标点、转小写，用于去重与近似判断 */
export const normalizeRuleText = (text: string): string =>
  text
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。；、！？：:,.;!?"'“”‘’（）()【】[\]《》<>—\-·…~～]/g, '')
    .toLowerCase();

const bigrams = (s: string): Set<string> => {
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  return out;
};

const jaccard = (a: Set<string>, b: Set<string>): number => {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
};

const NEAR_DUP_THRESHOLD = 0.6;

/** 规则 id 由归一化文本哈希得到，同一条规则在不同版本之间 id 稳定 */
export const ruleIdFor = (text: string): string => {
  let h = 2166136261;
  const s = normalizeRuleText(text);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `r_${(h >>> 0).toString(36)}`;
};

export const isRuleTextAllowed = (text: string): boolean => {
  const t = text.trim();
  if (t.length < 4 || t.length > RULE_LIMITS.maxCharsPerRule) return false;
  return !FORBIDDEN_RULE_PATTERNS.some((re) => re.test(t));
};

const isCategory = (c: unknown): c is RuleCategory =>
  typeof c === 'string' && (CATEGORY_ORDER as string[]).includes(c);

const clamp01 = (n: number): number => Math.max(0, Math.min(1, n));

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const daysBetween = (from: string, to: string): number => {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.floor((b - a) / 86400000);
};

const rankRules = (a: PersonalRule, b: PersonalRule): number =>
  b.evidence - a.evidence ||
  b.confidence - a.confidence ||
  b.last_confirmed.localeCompare(a.last_confirmed);

const sortForRender = (rules: PersonalRule[]): PersonalRule[] => {
  const active = rules.filter((r) => r.status === 'active');
  const candidates = rules.filter((r) => r.status === 'candidate');
  const orderedActive: PersonalRule[] = [];
  for (const cat of CATEGORY_ORDER) {
    orderedActive.push(...active.filter((r) => r.category === cat).sort(rankRules));
  }
  return [...orderedActive, ...candidates.sort(rankRules)];
};

/**
 * 把学习器产出的规则合并进当前规则库，并执行全部硬约束：
 *   清洗（分类/字数/黑名单）→ 与旧规则对齐（同义合并保留 id）→ 转正（evidence ≥ 2）
 *   → 淘汰过时 → 去重 → 分类配额 → 总条数上限 → 渲染预算（按优先级从低到高丢）
 * 当前规则库里「没被模型列出」的规则视为被删除（模型输出的是完整规则库）。
 */
export const applyLearnedRules = (
  current: PersonalRule[],
  learned: LearnedRule[],
  today: string,
): PersonalRule[] => {
  // 1) 清洗模型产出
  const cleaned: Array<Pick<PersonalRule, 'category' | 'text' | 'evidence' | 'confidence' | 'first_seen' | 'last_confirmed'>> = [];
  for (const raw of learned) {
    if (!raw || typeof raw.text !== 'string' || !isCategory(raw.category)) continue;
    const text = raw.text.trim().replace(/^[-•·]\s*/, '');
    if (!isRuleTextAllowed(text)) continue;
    const evidence = Math.max(1, Math.round(Number(raw.evidence) || 1));
    const confidence = clamp01(Number(raw.confidence) || 0);
    cleaned.push({
      category: raw.category,
      text,
      evidence,
      confidence,
      first_seen: typeof raw.first_seen === 'string' && ISO_DATE.test(raw.first_seen) ? raw.first_seen : today,
      last_confirmed:
        typeof raw.last_confirmed === 'string' && ISO_DATE.test(raw.last_confirmed) ? raw.last_confirmed : today,
    });
  }

  // 2) 与当前规则库对齐：同义合并，保留旧 id 与 first_seen
  const pool: PersonalRule[] = [...current];
  const merged: PersonalRule[] = [];
  for (const item of cleaned) {
    const key = normalizeRuleText(item.text);
    const grams = bigrams(key);
    let matchIndex = -1;
    for (let i = 0; i < pool.length; i += 1) {
      const ek = normalizeRuleText(pool[i].text);
      if (ek === key || jaccard(grams, bigrams(ek)) >= NEAR_DUP_THRESHOLD) {
        matchIndex = i;
        break;
      }
    }

    if (matchIndex >= 0) {
      const match = pool.splice(matchIndex, 1)[0];
      const preferLearnedText = item.text.length <= match.text.length && item.confidence >= match.confidence;
      merged.push({
        id: match.id,
        category: item.category,
        text: preferLearnedText ? item.text : match.text,
        evidence: Math.max(match.evidence, item.evidence),
        confidence: Math.max(match.confidence, item.confidence),
        status: match.status,
        first_seen: match.first_seen,
        last_confirmed: item.last_confirmed,
      });
    } else {
      merged.push({
        id: ruleIdFor(item.text),
        category: item.category,
        text: item.text,
        evidence: item.evidence,
        confidence: item.confidence,
        status: 'candidate', // 新规则一律先当候选，下面按证据门槛转正
        first_seen: item.first_seen,
        last_confirmed: item.last_confirmed,
      });
    }
  }

  // 3) 转正：只有证据足够的新规则才生效（单次偶发改动不会变成长期偏好）
  for (const r of merged) {
    if (r.status === 'candidate' && r.evidence >= RULE_LIMITS.promoteEvidence && r.confidence >= RULE_LIMITS.promoteConfidence) {
      r.status = 'active';
    }
  }

  // 4) 淘汰过时
  const fresh = merged.filter((r) => {
    const age = daysBetween(r.last_confirmed, today);
    if (age < 0) return true;
    return r.status === 'active' ? age <= RULE_LIMITS.retireDays : age <= RULE_LIMITS.candidateRetireDays;
  });

  // 5) 去重（合并后仍可能出现同文），保留证据更强者
  const deduped: PersonalRule[] = [];
  for (const r of fresh.sort(rankRules)) {
    const key = normalizeRuleText(r.text);
    if (deduped.some((d) => normalizeRuleText(d.text) === key)) continue;
    deduped.push(r);
  }

  // 6) 配额：每类上限 + 总条数上限
  const actives = deduped.filter((r) => r.status === 'active');
  const candidates = deduped.filter((r) => r.status === 'candidate');

  const cappedActives: PersonalRule[] = [];
  for (const cat of CATEGORY_ORDER) {
    cappedActives.push(...actives.filter((r) => r.category === cat).sort(rankRules).slice(0, PER_CATEGORY_CAP[cat]));
  }
  const finalActives = cappedActives.sort(rankRules).slice(0, RULE_LIMITS.maxActiveRules);
  const finalCandidates = candidates.sort(rankRules).slice(0, RULE_LIMITS.maxCandidateRules);

  // 7) 渲染预算：超出字数 / token 上限时，从优先级最低的生效规则开始丢
  let result = sortForRender([...finalActives, ...finalCandidates]);
  for (;;) {
    const rendered = renderPersonalization(result);
    const withinChars = rendered.length <= RULE_LIMITS.maxRenderedChars;
    const withinTokens = estimateTokens(rendered) <= RULE_LIMITS.maxRenderedTokens;
    if (withinChars && withinTokens) break;
    const activeNow = result.filter((r) => r.status === 'active').sort(rankRules);
    if (activeNow.length <= 1) break;
    const drop = activeNow[activeNow.length - 1];
    result = result.filter((r) => r.id !== drop.id);
  }

  return result;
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

/**
 * 初稿与终稿「有差异的区间」长度（去掉空白后，掐头去尾中间那段的长度）。
 * 只用来判断是否值得送去学习，不是精确编辑距离。
 */
export const editSpan = (before: string, after: string): number => {
  const a = before.replace(/\s+/g, '');
  const b = after.replace(/\s+/g, '');
  let start = 0;
  const max = Math.min(a.length, b.length);
  while (start < max && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }
  return Math.max(endA - start + 1, endB - start + 1);
};

export const isMeaningfulEdit = (before: string, after: string): boolean =>
  editSpan(before, after) >= RULE_LIMITS.minEditSpan;
