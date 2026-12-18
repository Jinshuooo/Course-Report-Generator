import { supabase } from './supabase';

const GUEST_VOCAB_PREFIX = 'cs_kp_vocab_';

const isGuestMode = (): boolean => {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem('isGuest') === 'true';
  } catch {
    return false;
  }
};

const getGuestVocabKey = (subject: string): string => `${GUEST_VOCAB_PREFIX}${subject}`;

/**
 * 归一化单个知识点名称：全角字母/数字/标点/空格转半角，并去除首尾空白。
 */
export const normalizeKnowledgeName = (raw: string): string => {
  let result = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x3000) {
      result += ' ';
    } else if (code >= 0xff01 && code <= 0xff5e) {
      result += String.fromCharCode(code - 0xfee0);
    } else {
      result += raw[i];
    }
  }
  return result.trim();
};

/**
 * 批量归一化知识点列表：全角转半角、trim、去空、去重（保留首次出现顺序）。
 */
export const normalizeKnowledgeNames = (names: string[]): string[] => {
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const raw of names) {
    if (typeof raw !== 'string') continue;
    const item = normalizeKnowledgeName(raw);
    if (!item || seen.has(item)) continue;
    seen.add(item);
    normalized.push(item);
  }

  return normalized;
};

const readGuestVocab = (subject: string): string[] => {
  try {
    const raw = localStorage.getItem(getGuestVocabKey(subject));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return normalizeKnowledgeNames(parsed.filter((item): item is string => typeof item === 'string'));
  } catch (err) {
    console.error('Failed to read guest knowledge vocab from localStorage:', err);
    return [];
  }
};

/**
 * 读取指定科目的知识点词表。
 * 登录用户从 Supabase 按 usage_count desc、last_used_at desc 读取；
 * 游客模式读取 localStorage 的 cs_kp_vocab_<subject>。
 */
export const fetchVocab = async (subject: string): Promise<string[]> => {
  const cleanSubject = subject.trim();
  if (!cleanSubject) return [];

  if (isGuestMode()) {
    return readGuestVocab(cleanSubject);
  }

  try {
    const {
      data: { session },
      error: authError,
    } = await supabase.auth.getSession();

    if (authError) {
      console.error('Failed to read auth session while fetching vocab:', authError);
      return [];
    }

    const userId = session?.user?.id;
    if (!userId) return [];

    const { data, error } = await supabase
      .from('knowledge_points')
      .select('name')
      .eq('user_id', userId)
      .eq('subject', cleanSubject)
      .order('usage_count', { ascending: false })
      .order('last_used_at', { ascending: false });

    if (error) {
      console.error('Failed to fetch knowledge points from Supabase:', error);
      return [];
    }

    return (data ?? [])
      .map((row) => row.name)
      .filter((name): name is string => typeof name === 'string');
  } catch (err) {
    console.error('Unexpected error while fetching knowledge vocab:', err);
    return [];
  }
};

/**
 * 将知识点名称写入指定科目的词表。
 * 会先归一化（trim、全角转半角、去空、去重）；
 * 登录用户按 (user_id, subject, name) upsert 并累加 usage_count、刷新 last_used_at；
 * 游客模式合并去重写入 localStorage。
 */
export const addVocabNames = async (subject: string, names: string[]): Promise<void> => {
  const cleanSubject = subject.trim();
  const normalized = normalizeKnowledgeNames(names);
  if (!cleanSubject || normalized.length === 0) return;

  if (isGuestMode()) {
    try {
      const existing = readGuestVocab(cleanSubject);
      const merged = normalizeKnowledgeNames([...existing, ...normalized]);
      localStorage.setItem(getGuestVocabKey(cleanSubject), JSON.stringify(merged));
    } catch (err) {
      console.error('Failed to save guest knowledge vocab to localStorage:', err);
    }
    return;
  }

  try {
    const {
      data: { session },
      error: authError,
    } = await supabase.auth.getSession();

    if (authError) {
      console.error('Failed to read auth session while saving vocab:', authError);
      return;
    }

    const userId = session?.user?.id;
    if (!userId) return;

    const { data: existingRows, error: selectError } = await supabase
      .from('knowledge_points')
      .select('name, usage_count')
      .eq('user_id', userId)
      .eq('subject', cleanSubject)
      .in('name', normalized);

    if (selectError) {
      console.error('Failed to query existing knowledge points:', selectError);
    }

    const countMap = new Map<string, number>();
    for (const row of existingRows ?? []) {
      if (typeof row.name === 'string' && typeof row.usage_count === 'number') {
        countMap.set(row.name, row.usage_count);
      }
    }

    const now = new Date().toISOString();
    const rows = normalized.map((name) => ({
      user_id: userId,
      subject: cleanSubject,
      name,
      usage_count: (countMap.get(name) ?? 0) + 1,
      last_used_at: now,
    }));

    const { error: upsertError } = await supabase
      .from('knowledge_points')
      .upsert(rows, { onConflict: 'user_id,subject,name' });

    if (upsertError) {
      console.error('Failed to upsert knowledge points to Supabase:', upsertError);
    }
  } catch (err) {
    console.error('Unexpected error while saving knowledge vocab:', err);
  }
};
