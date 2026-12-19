import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useAppContext } from '../contexts/AppContext';
import { Modal, type ModalHandle } from './ui/Modal';
import { APP_VERSION } from '../lib/version';
import type { ReportMode } from '../lib/deepseek';
import {
  DEFAULT_PROMPTS,
  fetchUserPrompt,
  resetUserPrompt,
  saveUserPrompt,
} from '../lib/promptStore';
import {
  AlertCircle,
  Check,
  ExternalLink,
  Eye,
  EyeOff,
  Key,
  Loader2,
  RotateCcw,
} from 'lucide-react';

export interface SettingsModalProps {
  onClose: () => void;
}

type PromptSaveState = 'idle' | 'saving' | 'saved' | 'error';

const PROMPT_DEBOUNCE_MS = 800;

export const SettingsModal: React.FC<SettingsModalProps> = ({ onClose }) => {
  const { apiKey, setApiKey, isGuest, user } = useAppContext();
  const [localKey, setLocalKey] = useState(apiKey);
  const [showKey, setShowKey] = useState(false);
  const [saved, setSaved] = useState(false);

  const [promptMode, setPromptMode] = useState<ReportMode>(() =>
    localStorage.getItem('cs_last_mode') === 'plain' ? 'plain' : 'template'
  );
  const [promptText, setPromptText] = useState('');
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [promptSaveState, setPromptSaveState] = useState<PromptSaveState>('idle');
  const [promptError, setPromptError] = useState('');
  const [isResettingPrompt, setIsResettingPrompt] = useState(false);

  const modalRef = useRef<ModalHandle | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const promptDebounceRef = useRef<number | null>(null);
  const pendingSaveRef = useRef<{ mode: ReportMode; text: string } | null>(null);
  const inFlightWritesRef = useRef<Partial<Record<ReportMode, Promise<void>>>>({});
  const saveSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const activeModeRef = useRef<ReportMode>(promptMode);

  const isForced = !apiKey;
  const targetLoadKey = `${promptMode}:${isGuest ? 'guest' : user?.id ?? 'anon'}`;
  const isLoadingPrompt = loadedKey !== targetLoadKey;

  useEffect(() => {
    activeModeRef.current = promptMode;
  }, [promptMode]);

  const enqueuePromptWrite = useCallback(
    (mode: ReportMode, task: () => Promise<void>, seq: number | null, isReset = false) => {
      const previous = inFlightWritesRef.current[mode];
      const promise = (previous ? previous.catch(() => {}) : Promise.resolve())
        .then(task)
        .then(() => {
          if (
            seq !== null &&
            mountedRef.current &&
            saveSeqRef.current === seq &&
            activeModeRef.current === mode
          ) {
            setPromptSaveState('saved');
            setPromptError('');
          }
        })
        .catch(() => {
          if (
            seq !== null &&
            mountedRef.current &&
            saveSeqRef.current === seq &&
            activeModeRef.current === mode
          ) {
            setPromptSaveState('error');
            setPromptError(isReset ? '恢复默认失败，请稍后重试' : '保存失败，请稍后重试');
          }
        })
        .finally(() => {
          if (inFlightWritesRef.current[mode] === promise) {
            delete inFlightWritesRef.current[mode];
          }
        });

      inFlightWritesRef.current[mode] = promise;
      return promise;
    },
    []
  );

  useEffect(() => {
    let cancelled = false;

    const loadPrompt = async () => {
      const pendingWrite = inFlightWritesRef.current[promptMode];
      if (pendingWrite) {
        await pendingWrite.catch(() => {});
      }
      if (cancelled) return;

      const customPrompt = await fetchUserPrompt(promptMode);
      if (cancelled) return;

      setPromptText(customPrompt ?? DEFAULT_PROMPTS[promptMode]);
      setLoadedKey(targetLoadKey);
    };

    void loadPrompt();

    return () => {
      cancelled = true;
    };
  }, [promptMode, targetLoadKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
      }
      if (promptDebounceRef.current) {
        window.clearTimeout(promptDebounceRef.current);
        promptDebounceRef.current = null;
      }
      if (pendingSaveRef.current) {
        const pending = pendingSaveRef.current;
        pendingSaveRef.current = null;
        void enqueuePromptWrite(pending.mode, () => saveUserPrompt(pending.mode, pending.text), null);
      }
    };
  }, [enqueuePromptWrite]);

  const handlePromptModeChange = (nextMode: ReportMode) => {
    if (nextMode === promptMode || isResettingPrompt) return;

    if (promptDebounceRef.current) {
      window.clearTimeout(promptDebounceRef.current);
      promptDebounceRef.current = null;
    }

    const seq = ++saveSeqRef.current;
    if (pendingSaveRef.current) {
      const pending = pendingSaveRef.current;
      pendingSaveRef.current = null;
      void enqueuePromptWrite(pending.mode, () => saveUserPrompt(pending.mode, pending.text), seq);
    }

    setPromptSaveState('idle');
    setPromptError('');
    setPromptMode(nextMode);
  };

  const handlePromptChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    if (isLoadingPrompt || isResettingPrompt) return;

    const nextText = e.target.value;
    const targetMode = promptMode;

    setPromptText(nextText);
    setPromptSaveState('saving');
    setPromptError('');

    if (promptDebounceRef.current) {
      window.clearTimeout(promptDebounceRef.current);
    }

    pendingSaveRef.current = { mode: targetMode, text: nextText };
    promptDebounceRef.current = window.setTimeout(() => {
      promptDebounceRef.current = null;
      pendingSaveRef.current = null;
      const seq = ++saveSeqRef.current;
      void enqueuePromptWrite(targetMode, () => saveUserPrompt(targetMode, nextText), seq);
    }, PROMPT_DEBOUNCE_MS);
  };

  const handleResetPrompt = async () => {
    if (isLoadingPrompt || isResettingPrompt) return;

    if (promptDebounceRef.current) {
      window.clearTimeout(promptDebounceRef.current);
      promptDebounceRef.current = null;
    }
    pendingSaveRef.current = null;

    const targetMode = promptMode;
    const seq = ++saveSeqRef.current;

    setIsResettingPrompt(true);
    setPromptText(DEFAULT_PROMPTS[targetMode]);
    setPromptSaveState('saving');
    setPromptError('');

    try {
      await enqueuePromptWrite(targetMode, () => resetUserPrompt(targetMode), seq, true);
    } finally {
      if (mountedRef.current) {
        setIsResettingPrompt(false);
      }
    }
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    const key = localKey.trim();
    if (!key || saved) return;
    setApiKey(key);
    setSaved(true);
    saveTimerRef.current = window.setTimeout(() => {
      modalRef.current?.close();
    }, 700);
  };

  const titleContent = (
    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
      <div
        style={{
          width: '32px',
          height: '32px',
          borderRadius: '8px',
          backgroundColor: 'var(--color-coral-soft)',
          color: 'var(--color-coral)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}
      >
        <Key size={18} />
      </div>
      <span>设置</span>
    </div>
  );

  const canSave = Boolean(localKey.trim()) && !saved;

  return (
    <Modal
      isOpen={true}
      onClose={onClose}
      dismissible={!isForced}
      title={titleContent}
      description={isForced ? '配置 API Key 后即可开始使用' : undefined}
      maxWidth="560px"
      apiRef={modalRef}
      footer={
        <>
          {!isForced && (
            <button
              type="button"
              onClick={() => modalRef.current?.close()}
              className="cs-btn cs-btn-secondary"
            >
              取消
            </button>
          )}
          <button
            type="submit"
            form="settings-form"
            disabled={!canSave}
            className={`cs-btn${saved ? ' is-saved' : ''}`}
          >
            {saved ? (
              <>
                <Check size={18} />
                <span>已保存</span>
              </>
            ) : (
              <span>保存</span>
            )}
          </button>
        </>
      }
    >
      <form id="settings-form" onSubmit={handleSave}>
        <div className="cs-settings">
          <section
            className="cs-settings-group cs-stagger-item"
            style={{ '--stagger': 0 } as React.CSSProperties}
          >
            <h3 className="cs-settings-group-title">模型服务</h3>

            <div className="cs-field-row">
              <label htmlFor="deepseek-api-key" className="cs-field-label">
                API Key
              </label>
              <div className="cs-field-control">
                <div className="cs-input-affix">
                  <input
                    id="deepseek-api-key"
                    type={showKey ? 'text' : 'password'}
                    value={localKey}
                    onChange={(e) => setLocalKey(e.target.value)}
                    placeholder="sk-..."
                    required
                    className="cs-input cs-input-mono"
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    onClick={() => setShowKey(!showKey)}
                    className="cs-btn-icon cs-input-affix-btn"
                    title={showKey ? '隐藏密钥' : '显示密钥'}
                    aria-label={showKey ? '隐藏密钥' : '显示密钥'}
                  >
                    {showKey ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                </div>

                <div className="cs-field-hint">
                  <span>前往</span>
                  <a
                    href="https://platform.deepseek.com/"
                    target="_blank"
                    rel="noreferrer"
                    className="cs-field-link"
                  >
                    DeepSeek 开放平台
                    <ExternalLink size={12} />
                  </a>
                  <span>获取</span>
                </div>
              </div>
            </div>
          </section>

          <section
            className="cs-settings-group cs-stagger-item"
            style={{ '--stagger': 1 } as React.CSSProperties}
          >
            <h3 className="cs-settings-group-title">提示词</h3>

            <div className="cs-mode-switch" role="group" aria-label="提示词模式">
              <button
                type="button"
                className="cs-mode-option"
                aria-pressed={promptMode === 'template'}
                disabled={isResettingPrompt}
                onClick={() => handlePromptModeChange('template')}
              >
                模板反馈
              </button>
              <button
                type="button"
                className="cs-mode-option"
                aria-pressed={promptMode === 'plain'}
                disabled={isResettingPrompt}
                onClick={() => handlePromptModeChange('plain')}
              >
                普通反馈
              </button>
            </div>

            <div className="cs-prompt-editor">
              <textarea
                id="system-prompt-editor"
                value={isLoadingPrompt ? '' : promptText}
                onChange={handlePromptChange}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.stopPropagation();
                  }
                }}
                placeholder={
                  isLoadingPrompt
                    ? '正在加载提示词…'
                    : '输入自定义系统提示词（留空则使用内置默认）'
                }
                aria-label={
                  promptMode === 'template' ? '模板反馈系统提示词' : '普通反馈系统提示词'
                }
                disabled={isLoadingPrompt || isResettingPrompt}
                rows={12}
                className="cs-input cs-textarea cs-prompt-textarea"
                spellCheck={false}
              />

              <div className="cs-prompt-actions">
                <div
                  className={`cs-prompt-status${
                    promptSaveState !== 'idle' ? ` is-${promptSaveState}` : ''
                  }`}
                  role="status"
                  aria-live="polite"
                >
                  {isLoadingPrompt ? (
                    <>
                      <Loader2 size={13} className="cs-spinning" aria-hidden="true" />
                      <span>加载中…</span>
                    </>
                  ) : promptSaveState === 'saving' ? (
                    <>
                      <Loader2 size={13} className="cs-spinning" aria-hidden="true" />
                      <span>保存中…</span>
                    </>
                  ) : promptSaveState === 'saved' ? (
                    <>
                      <Check size={13} aria-hidden="true" />
                      <span>已保存</span>
                    </>
                  ) : promptSaveState === 'error' ? (
                    <>
                      <AlertCircle size={13} aria-hidden="true" />
                      <span>{promptError || '保存失败'}</span>
                    </>
                  ) : (
                    <span>修改后自动保存</span>
                  )}
                </div>

                <button
                  type="button"
                  onClick={handleResetPrompt}
                  disabled={isLoadingPrompt || isResettingPrompt}
                  className="cs-btn cs-btn-secondary cs-btn-sm cs-prompt-reset-btn"
                >
                  <RotateCcw size={14} aria-hidden="true" />
                  <span>恢复默认</span>
                </button>
              </div>
            </div>
          </section>

          <section
            className="cs-settings-group cs-stagger-item"
            style={{ '--stagger': 2 } as React.CSSProperties}
          >
            <h3 className="cs-settings-group-title">账户与存储</h3>

            <div className="cs-info-list">
              <div className="cs-info-row">
                <span className="cs-info-key">身份</span>
                <span className="cs-info-value">
                  {isGuest ? '游客模式' : user?.email ?? '未登录'}
                </span>
              </div>
              <div className="cs-info-row">
                <span className="cs-info-key">Key 存储</span>
                <span className="cs-info-value">
                  {isGuest ? '仅本地浏览器' : '云端账户'}
                </span>
              </div>
              <div className="cs-info-row">
                <span className="cs-info-key">版本</span>
                <span className="cs-info-value">v{APP_VERSION}</span>
              </div>
            </div>
          </section>
        </div>
      </form>
    </Modal>
  );
};
