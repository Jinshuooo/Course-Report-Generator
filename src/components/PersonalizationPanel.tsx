import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Loader2, RotateCcw, Trash2 } from 'lucide-react';
import { useAppContext } from '../contexts/AppContext';
import { PLAIN_SYSTEM_PROMPT, SYSTEM_PROMPT, type ReportMode } from '../lib/deepseek';
import {
  CATEGORY_LABEL,
  CATEGORY_ORDER,
  PROMOTE_EVIDENCE,
  fetchActivePersonalization,
  renderPersonalization,
  type ActivePersonalization,
  type PersonalRule,
} from '../lib/personalization';
import {
  fetchLatestSummaryJob,
  listPromptVersions,
  rollbackPrompt,
  saveManualNote,
  savePersonalization,
  savePromptEnabled,
  type PromptSummaryJob,
  type TeacherPromptVersion,
} from '../lib/reports';

const SOURCE_LABEL: Record<string, string> = {
  summary: '学习',
  consolidation: '整合',
  manual: '手动',
  rollback: '回滚',
};

const JOB_STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  succeeded: '已更新',
  no_change: '无变化',
  failed: '失败',
  skipped: '跳过',
};

const JOB_TRIGGER_LABEL: Record<string, string> = {
  copy: '复制触发',
  schedule_daily: '每日增量',
  schedule_weekly: '每周整合',
  manual: '手动',
};

const formatTime = (iso: string | null): string => {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
};

const fetchAll = async (mode: ReportMode) => {
  const [pers, vers, job] = await Promise.all([
    fetchActivePersonalization(mode),
    listPromptVersions(mode),
    fetchLatestSummaryJob(mode),
  ]);
  return { pers, vers, job };
};

export const PersonalizationPanel: React.FC = () => {
  const { user, isGuest } = useAppContext();
  const isLoggedIn = Boolean(user && !isGuest);

  const [mode, setMode] = useState<ReportMode>(() =>
    localStorage.getItem('cs_last_mode') === 'plain' ? 'plain' : 'template'
  );
  const [active, setActive] = useState<ActivePersonalization | null>(null);
  const [versions, setVersions] = useState<TeacherPromptVersion[]>([]);
  const [latestJob, setLatestJob] = useState<PromptSummaryJob | null>(null);
  const [loading, setLoading] = useState(true);
  const [enabled, setEnabled] = useState(true);
  const [noteDraft, setNoteDraft] = useState('');
  const [noteStatus, setNoteStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [busyRuleId, setBusyRuleId] = useState<string | null>(null);
  const [rollingBack, setRollingBack] = useState<number | null>(null);
  const [expandedVersion, setExpandedVersion] = useState<number | null>(null);

  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isLoggedIn) return;
    let cancelled = false;

    const load = async () => {
      const { pers, vers, job } = await fetchAll(mode);
      if (cancelled) return;
      setActive(pers);
      setVersions(vers);
      setLatestJob(job);
      setNoteDraft(pers.manualNote);
      setEnabled(pers.enabled);
      setLoading(false);
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [isLoggedIn, mode]);

  const handleModeChange = (next: ReportMode) => {
    if (next === mode) return;
    setMode(next);
    setActive(null);
    setVersions([]);
    setLatestJob(null);
    setNoteDraft('');
    setNoteStatus('idle');
    setExpandedVersion(null);
    setLoading(true);
  };

  const refreshAfterChange = async () => {
    const { pers, vers, job } = await fetchAll(mode);
    if (!mountedRef.current) return;
    setActive(pers);
    setVersions(vers);
    setLatestJob(job);
  };

  const handleDeleteRule = async (rule: PersonalRule) => {
    if (!active || busyRuleId !== null) return;
    const nextRules = active.rules.filter((item) => item.id !== rule.id);
    const rendered = renderPersonalization(nextRules);
    const changeSummary = `删除规则：${rule.text}`.slice(0, 500);

    setBusyRuleId(rule.id);
    try {
      const saved = await savePersonalization(mode, nextRules, rendered, changeSummary);
      if (saved) await refreshAfterChange();
    } finally {
      if (mountedRef.current) setBusyRuleId(null);
    }
  };

  const handleToggleEnabled = async () => {
    if (!isLoggedIn) return;
    const next = !enabled;
    setEnabled(next);
    const ok = await savePromptEnabled(mode, next);
    if (!ok && mountedRef.current) setEnabled(!next);
  };

  const handleNoteBlur = async () => {
    if (!isLoggedIn || !active) return;
    const nextNote = noteDraft.slice(0, 300);
    if (nextNote === active.manualNote) return;

    setNoteStatus('saving');
    const ok = await saveManualNote(mode, nextNote);
    if (!mountedRef.current) return;
    if (ok) {
      setActive((prev) => (prev ? { ...prev, manualNote: nextNote } : prev));
      setNoteStatus('saved');
    } else {
      setNoteStatus('idle');
    }
  };

  const handleRollback = async (version: number) => {
    if (rollingBack !== null) return;
    setRollingBack(version);
    try {
      const result = await rollbackPrompt(mode, version);
      if (result) await refreshAfterChange();
    } finally {
      if (mountedRef.current) setRollingBack(null);
    }
  };

  const basePrompt = mode === 'plain' ? PLAIN_SYSTEM_PROMPT : SYSTEM_PROMPT;
  const rules = active?.rules ?? [];
  const activeRules = rules.filter((rule) => rule.status === 'active');
  const candidateRules = rules.filter((rule) => rule.status === 'candidate');

  return (
    <section
      className="cs-settings-group cs-stagger-item"
      style={{ '--stagger': 1 } as React.CSSProperties}
    >
      <h3 className="cs-settings-group-title">个性化提示词</h3>

      <div className="cs-mode-switch" role="group" aria-label="个性化提示词模式">
        <button
          type="button"
          className="cs-mode-option"
          aria-pressed={mode === 'template'}
          onClick={() => handleModeChange('template')}
        >
          模板反馈
        </button>
        <button
          type="button"
          className="cs-mode-option"
          aria-pressed={mode === 'plain'}
          onClick={() => handleModeChange('plain')}
        >
          普通反馈
        </button>
      </div>

      {!isLoggedIn ? (
        <>
          <div className="cs-kp-empty">登录后开启个性化提示词</div>
          <details className="cs-prompt-details">
            <summary className="cs-prompt-details-summary">
              系统默认提示词（只读）
              <ChevronDown size={16} className="cs-prompt-details-chevron" aria-hidden="true" />
            </summary>
            <pre className="cs-prompt-preview">{basePrompt}</pre>
          </details>
        </>
      ) : loading ? (
        <div className="cs-prompt-status" role="status">
          <Loader2 size={13} className="cs-spinning" aria-hidden="true" />
          <span>加载中…</span>
        </div>
      ) : (
        <>
          <details className="cs-prompt-details">
            <summary className="cs-prompt-details-summary">
              系统默认提示词（只读）
              <ChevronDown size={16} className="cs-prompt-details-chevron" aria-hidden="true" />
            </summary>
            <pre className="cs-prompt-preview">{basePrompt}</pre>
          </details>

          <div className="cs-personalization-block">
            <div className="cs-personalization-head">
              <span className="cs-personalization-title">
                个性化提示词{active?.version != null ? ` v${active.version}` : ''}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={enabled}
                aria-label="启用个性化提示词"
                title="启用个性化提示词"
                onClick={handleToggleEnabled}
                className={`cs-switch${enabled ? ' is-on' : ''}`}
              >
                <span className="cs-switch-thumb" aria-hidden="true" />
              </button>
            </div>

            {activeRules.length === 0 ? (
              <div className="cs-kp-empty">暂无规则</div>
            ) : (
              <div className="cs-rule-groups">
                {CATEGORY_ORDER.map((category) => {
                  const items = activeRules.filter((rule) => rule.category === category);
                  if (items.length === 0) return null;
                  return (
                    <div className="cs-rule-group" key={category}>
                      <div className="cs-rule-group-title">{CATEGORY_LABEL[category]}</div>
                      <ul className="cs-rule-list">
                        {items.map((rule) => (
                          <li className="cs-rule-item" key={rule.id}>
                            <span className="cs-rule-text">{rule.text}</span>
                            <button
                              type="button"
                              onClick={() => handleDeleteRule(rule)}
                              disabled={busyRuleId !== null}
                              className="cs-rule-delete"
                              aria-label={`删除规则 ${rule.text}`}
                              title="删除"
                            >
                              {busyRuleId === rule.id ? (
                                <Loader2 size={14} className="cs-spinning" />
                              ) : (
                                <Trash2 size={14} />
                              )}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </div>
            )}

            {candidateRules.length > 0 && (
              <div className="cs-rule-group">
                <div className="cs-rule-group-title">观察中</div>
                <ul className="cs-rule-list cs-rule-list-candidate">
                  {candidateRules.map((rule) => (
                    <li className="cs-rule-item is-candidate" key={rule.id}>
                      <span className="cs-rule-text">{rule.text}</span>
                      <span className="cs-rule-hint">出现 {PROMOTE_EVIDENCE} 次后生效</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          <div className="cs-personalization-sub">
            <label htmlFor="personalization-manual-note" className="cs-field-label">
              老师本人补充
            </label>
            <textarea
              id="personalization-manual-note"
              value={noteDraft}
              maxLength={300}
              rows={3}
              onChange={(e) => {
                setNoteDraft(e.target.value);
                if (noteStatus !== 'idle') setNoteStatus('idle');
              }}
              onBlur={handleNoteBlur}
              className="cs-input cs-textarea cs-personalization-note"
            />
            <div className="cs-prompt-actions">
              <div
                className={`cs-prompt-status${noteStatus !== 'idle' ? ` is-${noteStatus}` : ''}`}
                role="status"
                aria-live="polite"
              >
                {noteStatus === 'saving' ? (
                  <>
                    <Loader2 size={13} className="cs-spinning" aria-hidden="true" />
                    <span>保存中…</span>
                  </>
                ) : noteStatus === 'saved' ? (
                  <>
                    <Check size={13} aria-hidden="true" />
                    <span>已保存</span>
                  </>
                ) : null}
              </div>
              <span className="cs-personalization-count">{noteDraft.length}/300</span>
            </div>
          </div>

          <div className="cs-personalization-sub">
            <div className="cs-rule-group-title">版本历史</div>
            {versions.length === 0 ? (
              <div className="cs-kp-empty">暂无版本</div>
            ) : (
              <div className="cs-info-list">
                {versions.map((version) => (
                  <div className="cs-version-row" key={version.id}>
                    <div className="cs-version-main">
                      <div className="cs-version-head">
                        <span className="cs-version-num">v{version.version}</span>
                        <span className="cs-version-source">
                          {SOURCE_LABEL[version.source] ?? version.source}
                        </span>
                        {version.status === 'active' && (
                          <span className="cs-version-active">生效中</span>
                        )}
                        <span className="cs-version-meta">{formatTime(version.created_at)}</span>
                      </div>
                      {version.change_summary && (
                        <div className="cs-version-summary">{version.change_summary}</div>
                      )}
                      <div className="cs-version-meta">
                        {version.char_count} 字 · {version.est_tokens} token
                      </div>
                      {expandedVersion === version.version && (
                        <pre className="cs-prompt-preview cs-version-preview">
                          {version.rendered || '（无规则）'}
                        </pre>
                      )}
                    </div>
                    <div className="cs-version-actions">
                      <button
                        type="button"
                        className="cs-btn cs-btn-secondary cs-btn-sm"
                        onClick={() =>
                          setExpandedVersion(expandedVersion === version.version ? null : version.version)
                        }
                      >
                        <span>{expandedVersion === version.version ? '收起' : '查看'}</span>
                      </button>
                      {version.status !== 'active' && (
                        <button
                          type="button"
                          className="cs-btn cs-btn-secondary cs-btn-sm"
                          onClick={() => handleRollback(version.version)}
                          disabled={rollingBack !== null}
                        >
                          {rollingBack === version.version ? (
                            <Loader2 size={14} className="cs-spinning" aria-hidden="true" />
                          ) : (
                            <RotateCcw size={14} aria-hidden="true" />
                          )}
                          <span>回滚</span>
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="cs-personalization-sub">
            <div className="cs-rule-group-title">上次学习</div>
            {latestJob ? (
              <div className="cs-job-row">
                <span className={`cs-job-status is-${latestJob.status}`}>
                  {JOB_STATUS_LABEL[latestJob.status] ?? latestJob.status}
                </span>
                <span className="cs-job-meta">
                  v{latestJob.prompt_version_before ?? '-'} → v{latestJob.prompt_version_after ?? '-'}
                </span>
                <span className="cs-job-meta">
                  {JOB_TRIGGER_LABEL[latestJob.trigger] ?? latestJob.trigger}
                </span>
                <span className="cs-job-meta">{formatTime(latestJob.created_at)}</span>
              </div>
            ) : (
              <div className="cs-kp-empty">暂无记录</div>
            )}
          </div>
        </>
      )}
    </section>
  );
};
