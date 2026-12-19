import { PLAIN_SYSTEM_PROMPT, SYSTEM_PROMPT, type ReportMode } from './deepseek';
import { supabase } from './supabase';

export const DEFAULT_PROMPTS: Record<ReportMode, string> = {
  template: SYSTEM_PROMPT,
  plain: PLAIN_SYSTEM_PROMPT,
};

export const PROMPT_STORAGE_KEYS: Record<ReportMode, string> = {
  template: 'cs_prompt_template',
  plain: 'cs_prompt_plain',
};

const isGuestMode = (): boolean => {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem('isGuest') === 'true';
  } catch {
    return false;
  }
};

/**
 * 读取指定模式下的用户自定义系统提示词。
 * 登录用户从 user_data 读取，游客模式从 localStorage 读取；
 * 未设置、为空或出错时返回 null（调用方回退到内置默认提示词）。
 */
export const fetchUserPrompt = async (mode: ReportMode): Promise<string | null> => {
  const key = PROMPT_STORAGE_KEYS[mode];

  if (isGuestMode()) {
    try {
      const value = localStorage.getItem(key);
      if (typeof value !== 'string' || !value.trim()) {
        return null;
      }
      return value;
    } catch (err) {
      console.error('Failed to read user prompt from localStorage:', err);
      return null;
    }
  }

  try {
    const {
      data: { session },
      error: authError,
    } = await supabase.auth.getSession();

    if (authError) {
      console.error('Failed to read auth session while fetching prompt:', authError);
      return null;
    }

    const userId = session?.user?.id;
    if (!userId) {
      return null;
    }

    const { data, error } = await supabase
      .from('user_data')
      .select('value')
      .eq('user_id', userId)
      .eq('key', key)
      .maybeSingle();

    if (error) {
      console.error('Failed to fetch user prompt from Supabase:', error);
      return null;
    }

    const value = data?.value;
    if (typeof value !== 'string' || !value.trim()) {
      return null;
    }

    return value;
  } catch (err) {
    console.error('Unexpected error while fetching user prompt:', err);
    return null;
  }
};

/**
 * 保存指定模式下的用户自定义系统提示词。
 * 登录用户按 (user_id, key) upsert 到 user_data，游客模式写入 localStorage。
 */
export const saveUserPrompt = async (mode: ReportMode, text: string): Promise<void> => {
  const key = PROMPT_STORAGE_KEYS[mode];

  if (isGuestMode()) {
    try {
      localStorage.setItem(key, text);
    } catch (err) {
      console.error('Failed to save user prompt to localStorage:', err);
      throw err;
    }
    return;
  }

  const {
    data: { session },
    error: authError,
  } = await supabase.auth.getSession();

  if (authError) {
    console.error('Failed to read auth session while saving prompt:', authError);
    throw authError;
  }

  const userId = session?.user?.id;
  if (!userId) {
    const err = new Error('未登录，无法保存提示词');
    console.error('Failed to save user prompt:', err);
    throw err;
  }

  const { error } = await supabase
    .from('user_data')
    .upsert(
      {
        user_id: userId,
        key,
        value: text,
      },
      { onConflict: 'user_id,key' }
    );

  if (error) {
    console.error('Failed to upsert user prompt to Supabase:', error);
    throw error;
  }
};

/**
 * 恢复指定模式为内置默认提示词。
 * 登录用户写入空字符串（避免依赖 delete RLS 策略），游客模式移除 localStorage 项。
 */
export const resetUserPrompt = async (mode: ReportMode): Promise<void> => {
  const key = PROMPT_STORAGE_KEYS[mode];

  if (isGuestMode()) {
    try {
      localStorage.removeItem(key);
    } catch (err) {
      console.error('Failed to remove user prompt from localStorage:', err);
      throw err;
    }
    return;
  }

  await saveUserPrompt(mode, '');
};
