import { supabase } from './supabase';
import type { ReportMode } from './deepseek';
import { PROMPT_BASE_VERSION, type PersonalRule } from './personalization';

export const REPORT_PAGE_SIZE = 20;

export interface CreateReportInput {
  mode: ReportMode;
  studentName: string;
  subject: string;
  teacherLabel: string;
  classTime: string;
  homework: string;
  material: string;
  knowledgePoints: string[];
  generatedContent: string;
  aiBody: string;
  basePromptVersion: string;
  personalizationVersion: number | null;
  personalizationSnapshot: string;
}

export interface ReportRecord {
  id: string;
  mode: ReportMode;
  student_name: string;
  subject: string;
  teacher_label: string;
  class_time: string;
  homework: string;
  generated_content: string;
  final_content: string;
  version: number;
  is_finalized: boolean;
  finalized_at: string | null;
  created_at: string;
}

export interface TeacherPromptVersion {
  id: string;
  mode: ReportMode;
  version: number;
  status: 'active' | 'superseded';
  rules: PersonalRule[];
  rendered: string;
  rule_count: number;
  char_count: number;
  est_tokens: number;
  base_prompt_version: string;
  parent_version: number | null;
  source: 'summary' | 'consolidation' | 'manual' | 'rollback';
  change_summary: string;
  job_id: string | null;
  created_at: string;
}

export interface PromptSummaryJob {
  id: string;
  mode: ReportMode;
  trigger: string;
  status: 'running' | 'succeeded' | 'no_change' | 'failed' | 'skipped';
  prompt_version_before: number | null;
  prompt_version_after: number | null;
  error: string;
  created_at: string;
  started_at: string;
  finished_at: string | null;
}

export const createReport = async (input: CreateReportInput): Promise<string | null> => {
  try {
    const { data, error } = await supabase
      .from('reports')
      .insert({
        mode: input.mode,
        student_name: input.studentName,
        subject: input.subject,
        teacher_label: input.teacherLabel,
        class_time: input.classTime,
        homework: input.homework,
        material: input.material,
        knowledge_points: input.knowledgePoints,
        generated_content: input.generatedContent,
        ai_body: input.aiBody,
        base_prompt_version: input.basePromptVersion,
        personalization_version: input.personalizationVersion,
        personalization_snapshot: input.personalizationSnapshot,
      })
      .select('id')
      .single();

    if (error) {
      console.warn('createReport failed', error);
      return null;
    }
    return typeof data?.id === 'string' ? data.id : null;
  } catch (err) {
    console.warn('createReport failed', err);
    return null;
  }
};

export const saveReportDraft = async (reportId: string, content: string): Promise<boolean> => {
  try {
    const { error } = await supabase.rpc('save_report_draft', {
      p_report_id: reportId,
      p_content: content,
    });
    if (error) {
      console.warn('saveReportDraft failed', error);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('saveReportDraft failed', err);
    return false;
  }
};

export const confirmReport = async (reportId: string, content: string): Promise<ReportRecord | null> => {
  const { data, error } = await supabase.rpc('confirm_report', {
    p_report_id: reportId,
    p_content: content,
  });
  if (error) throw error;
  return (data as ReportRecord | null) ?? null;
};

/** 复制后静默触发学习：不 await、不提示、失败留给定时任务兜底 */
export const requestPromptLearning = (reportId: string): void => {
  try {
    void supabase.functions
      .invoke('summarize-teacher-prompt', {
        body: { reportId, basePromptVersion: PROMPT_BASE_VERSION },
      })
      .then(({ error }) => {
        if (error) console.warn('prompt learning invoke failed', error);
      })
      .catch((err) => {
        console.warn('prompt learning invoke failed', err);
      });
  } catch (err) {
    console.warn('prompt learning invoke failed', err);
  }
};

/** 已确认报告列表，按 finalized_at 倒序游标分页 */
export const listReports = async (mode: ReportMode, before?: string | null): Promise<ReportRecord[]> => {
  try {
    let query = supabase
      .from('reports')
      .select(
        'id, mode, student_name, subject, teacher_label, class_time, homework, generated_content, final_content, version, is_finalized, finalized_at, created_at'
      )
      .eq('mode', mode)
      .eq('is_finalized', true)
      .order('finalized_at', { ascending: false })
      .limit(REPORT_PAGE_SIZE);

    if (before) query = query.lt('finalized_at', before);

    const { data, error } = await query;
    if (error) {
      console.warn('listReports failed', error);
      return [];
    }
    return (data ?? []) as ReportRecord[];
  } catch (err) {
    console.warn('listReports failed', err);
    return [];
  }
};

export const listPromptVersions = async (mode: ReportMode): Promise<TeacherPromptVersion[]> => {
  try {
    const { data, error } = await supabase
      .from('teacher_prompt_versions')
      .select(
        'id, mode, version, status, rules, rendered, rule_count, char_count, est_tokens, base_prompt_version, parent_version, source, change_summary, job_id, created_at'
      )
      .eq('mode', mode)
      .order('version', { ascending: false })
      .limit(30);

    if (error) {
      console.warn('listPromptVersions failed', error);
      return [];
    }
    return (data ?? []) as TeacherPromptVersion[];
  } catch (err) {
    console.warn('listPromptVersions failed', err);
    return [];
  }
};

export const fetchLatestSummaryJob = async (mode: ReportMode): Promise<PromptSummaryJob | null> => {
  try {
    const { data, error } = await supabase
      .from('prompt_summary_jobs')
      .select(
        'id, mode, trigger, status, prompt_version_before, prompt_version_after, error, created_at, started_at, finished_at'
      )
      .eq('mode', mode)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      console.warn('fetchLatestSummaryJob failed', error);
      return null;
    }
    return (data as PromptSummaryJob | null) ?? null;
  } catch (err) {
    console.warn('fetchLatestSummaryJob failed', err);
    return null;
  }
};

export const rollbackPrompt = async (
  mode: ReportMode,
  toVersion: number
): Promise<TeacherPromptVersion | null> => {
  try {
    const { data, error } = await supabase.rpc('rollback_teacher_prompt', {
      p_mode: mode,
      p_to_version: toVersion,
    });
    if (error) {
      console.warn('rollbackPrompt failed', error);
      return null;
    }
    return (data as TeacherPromptVersion | null) ?? null;
  } catch (err) {
    console.warn('rollbackPrompt failed', err);
    return null;
  }
};

export const savePersonalization = async (
  mode: ReportMode,
  rules: PersonalRule[],
  rendered: string,
  changeSummary: string
): Promise<TeacherPromptVersion | null> => {
  try {
    const { data, error } = await supabase.rpc('save_teacher_personalization', {
      p_mode: mode,
      p_rules: rules,
      p_rendered: rendered,
      p_change_summary: changeSummary.slice(0, 500),
    });
    if (error) {
      console.warn('savePersonalization failed', error);
      return null;
    }
    return (data as TeacherPromptVersion | null) ?? null;
  } catch (err) {
    console.warn('savePersonalization failed', err);
    return null;
  }
};

export const saveManualNote = async (mode: ReportMode, manualNote: string): Promise<boolean> => {
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const teacherId = session?.user?.id;
    if (!teacherId) return false;

    const { error } = await supabase
      .from('teacher_prompt_settings')
      .upsert(
        {
          teacher_id: teacherId,
          mode,
          manual_note: manualNote.slice(0, 300),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'teacher_id,mode' }
      );

    if (error) {
      console.warn('saveManualNote failed', error);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('saveManualNote failed', err);
    return false;
  }
};

export const savePromptEnabled = async (mode: ReportMode, enabled: boolean): Promise<boolean> => {
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const teacherId = session?.user?.id;
    if (!teacherId) return false;

    const { error } = await supabase
      .from('teacher_prompt_settings')
      .upsert(
        {
          teacher_id: teacherId,
          mode,
          enabled,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'teacher_id,mode' }
      );

    if (error) {
      console.warn('savePromptEnabled failed', error);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('savePromptEnabled failed', err);
    return false;
  }
};
