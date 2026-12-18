import React, { useMemo, useRef, useState } from 'react';
import { AlertCircle, BookOpen, ChevronDown, ChevronUp, Loader2, Plus, Tags, X } from 'lucide-react';
import { Modal, type ModalHandle } from './ui/Modal';
import { selectKnowledgePoints } from '../lib/deepseek';
import { addVocabNames, fetchVocab, normalizeKnowledgeName, normalizeKnowledgeNames } from '../lib/knowledge';

export interface KnowledgeReviewModalProps {
  subject: string;
  notes: string;
  apiKey: string;
  initialVocab: string[];
  initialSelected: string[];
  onClose: () => void;
  onConfirm: (points: string[]) => void;
  onSkip: () => void;
  onUsage?: (promptTokens: number, completionTokens: number) => void;
}

export const KnowledgeReviewModal: React.FC<KnowledgeReviewModalProps> = ({
  subject,
  notes,
  apiKey,
  initialVocab,
  initialSelected,
  onClose,
  onConfirm,
  onSkip,
  onUsage,
}) => {
  const modalRef = useRef<ModalHandle | null>(null);
  const supplementInputRef = useRef<HTMLInputElement | null>(null);

  const [step, setStep] = useState<'init-vocab' | 'review'>(
    initialVocab.length === 0 ? 'init-vocab' : 'review'
  );
  const [vocab, setVocab] = useState<string[]>(initialVocab);
  const [selectedPoints, setSelectedPoints] = useState<string[]>(initialSelected);

  // Empty-vocab initialization state
  const [vocabDraft, setVocabDraft] = useState('');
  const [isSubmittingVocab, setIsSubmittingVocab] = useState(false);
  const [initError, setInitError] = useState('');

  // Review supplement input state
  const [query, setQuery] = useState('');
  const [browseOpen, setBrowseOpen] = useState(false);
  const [inputHint, setInputHint] = useState('');

  const parsedDraft = useMemo(
    () => normalizeKnowledgeNames(vocabDraft.split(/\r?\n/)),
    [vocabDraft]
  );

  const selectedSet = useMemo(() => new Set(selectedPoints), [selectedPoints]);
  const vocabSet = useMemo(() => new Set(vocab), [vocab]);
  const normalizedQuery = useMemo(() => normalizeKnowledgeName(query), [query]);

  const unselectedVocab = useMemo(
    () => vocab.filter((item) => !selectedSet.has(item)),
    [vocab, selectedSet]
  );

  const matchingVocab = useMemo(() => {
    if (!normalizedQuery) return [];
    const lower = normalizedQuery.toLowerCase();
    return unselectedVocab.filter((item) => item.toLowerCase().includes(lower));
  }, [normalizedQuery, unselectedVocab]);

  const handleSaveInitialVocab = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingVocab) return;

    if (parsedDraft.length === 0) {
      setInitError('请至少输入一个有效的知识点名称');
      return;
    }

    setIsSubmittingVocab(true);
    setInitError('');

    try {
      await addVocabNames(subject, parsedDraft);
      const savedVocab = await fetchVocab(subject);
      const effectiveVocab = savedVocab.length > 0 ? savedVocab : parsedDraft;
      const aiSelected = await selectKnowledgePoints(apiKey, subject, notes, effectiveVocab, onUsage);

      setVocab(effectiveVocab);
      setSelectedPoints(aiSelected);
      setStep('review');
    } catch (err: unknown) {
      setInitError(err instanceof Error ? err.message : '匹配知识点失败，请重试或跳过');
    } finally {
      setIsSubmittingVocab(false);
    }
  };

  const handleRemovePoint = (point: string) => {
    setSelectedPoints((prev) => prev.filter((item) => item !== point));
    setInputHint('');
  };

  const handleSelectVocabItem = (point: string) => {
    if (!selectedSet.has(point)) {
      setSelectedPoints((prev) => [...prev, point]);
    }
    setQuery('');
    setInputHint('');
    supplementInputRef.current?.focus();
  };

  const handleAddSupplement = () => {
    if (!normalizedQuery) return;

    if (selectedSet.has(normalizedQuery)) {
      setInputHint(`「${normalizedQuery}」已在已选列表中`);
      return;
    }

    setSelectedPoints((prev) => [...prev, normalizedQuery]);
    if (!vocabSet.has(normalizedQuery)) {
      setVocab((prev) => [...prev, normalizedQuery]);
    }
    setQuery('');
    setInputHint('');
    supplementInputRef.current?.focus();
  };

  const handleSupplementKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();

    if (!normalizedQuery) return;

    if (vocabSet.has(normalizedQuery)) {
      handleSelectVocabItem(normalizedQuery);
      return;
    }

    handleAddSupplement();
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
        <Tags size={18} />
      </div>
      <span>确认知识点</span>
    </div>
  );

  const visibleSuggestions = normalizedQuery
    ? matchingVocab
    : browseOpen
      ? unselectedVocab
      : [];

  const canAddCustom = Boolean(normalizedQuery) && !vocabSet.has(normalizedQuery) && !selectedSet.has(normalizedQuery);

  return (
    <Modal
      isOpen={true}
      onClose={onClose}
      dismissible={!isSubmittingVocab}
      title={titleContent}
      description={
        step === 'init-vocab'
          ? `当前「${subject}」知识点词表为空。可先录入常用知识点，保存后将由 AI 自动匹配；也可跳过直接生成。`
          : `科目：${subject} · 请核对本次课涉及的知识点，确认后再生成课堂报告。`
      }
      maxWidth="560px"
      apiRef={modalRef}
      footer={
        step === 'init-vocab' ? (
          <div className="cs-kp-footer-actions">
            <button
              type="button"
              onClick={() => modalRef.current?.close()}
              disabled={isSubmittingVocab}
              className="cs-btn cs-btn-secondary"
            >
              取消
            </button>
            <button
              type="button"
              onClick={onSkip}
              disabled={isSubmittingVocab}
              className="cs-btn cs-btn-secondary"
            >
              跳过，直接生成
            </button>
            <button
              type="submit"
              form="kp-init-form"
              disabled={isSubmittingVocab || parsedDraft.length === 0}
              className="cs-btn"
            >
              {isSubmittingVocab ? (
                <>
                  <Loader2 size={16} className="cs-spinning" />
                  <span>正在匹配...</span>
                </>
              ) : (
                <span>保存并继续</span>
              )}
            </button>
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={() => modalRef.current?.close()}
              className="cs-btn cs-btn-secondary"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => onConfirm(selectedPoints)}
              className="cs-btn"
            >
              确认并生成
            </button>
          </>
        )
      }
    >
      {step === 'init-vocab' ? (
        <form id="kp-init-form" onSubmit={handleSaveInitialVocab} className="cs-kp-modal-stack">
          <div className="cs-form-group" style={{ marginBottom: 0 }}>
            <label htmlFor="kp-init-textarea" className="cs-label">
              录入「{subject}」知识点词表（一行一个）
            </label>
            <textarea
              id="kp-init-textarea"
              value={vocabDraft}
              onChange={(e) => {
                setVocabDraft(e.target.value);
                if (initError) setInitError('');
              }}
              placeholder={'每行输入一个知识点，例如：\n串并联电路\n欧姆定律\n滑动变阻器取值范围\nU-I图像'}
              className="cs-input cs-kp-textarea"
              rows={6}
              disabled={isSubmittingVocab}
            />
            <div className="cs-kp-hint">
              已识别 {parsedDraft.length} 个知识点（保存时自动去空、去重并转换全角符号）
            </div>
          </div>

          {initError && (
            <div role="alert" className="cs-alert cs-alert-error">
              <AlertCircle size={16} className="cs-alert-icon" />
              <span>{initError}</span>
            </div>
          )}
        </form>
      ) : (
        <div className="cs-kp-modal-stack">
          {/* Selected Chips */}
          <div>
            <div className="cs-kp-section-head">
              <span className="cs-label" style={{ marginBottom: 0 }}>
                AI 选中的知识点（{selectedPoints.length}）
              </span>
            </div>

            {selectedPoints.length > 0 ? (
              <div className="cs-kp-chips" role="list" aria-label="已选知识点">
                {selectedPoints.map((point) => (
                  <span key={point} className="cs-kp-chip" role="listitem">
                    <span className="cs-kp-chip-text">{point}</span>
                    <button
                      type="button"
                      onClick={() => handleRemovePoint(point)}
                      className="cs-kp-chip-remove"
                      aria-label={`移除知识点 ${point}`}
                      title={`移除「${point}」`}
                    >
                      <X size={14} />
                    </button>
                  </span>
                ))}
              </div>
            ) : (
              <div className="cs-kp-empty">
                当前未选中任何知识点。可在下方从词表搜索补充或新增；若无需约束知识点，也可直接点击「确认并生成」。
              </div>
            )}
          </div>

          {/* Supplement Input & Vocab Filter */}
          <div>
            <div className="cs-kp-section-head">
              <label htmlFor="kp-supplement-input" className="cs-label" style={{ marginBottom: 0 }}>
                补充知识点
              </label>
              {unselectedVocab.length > 0 && !normalizedQuery && (
                <button
                  type="button"
                  onClick={() => setBrowseOpen((prev) => !prev)}
                  className="cs-kp-browse-btn"
                >
                  <BookOpen size={13} aria-hidden="true" />
                  <span>{browseOpen ? '收起词表' : `浏览词表 (${unselectedVocab.length})`}</span>
                  {browseOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                </button>
              )}
            </div>

            <div className="cs-kp-add-row">
              <input
                ref={supplementInputRef}
                id="kp-supplement-input"
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  if (inputHint) setInputHint('');
                }}
                onKeyDown={handleSupplementKeyDown}
                placeholder="输入关键词筛选词表，或输入新名称加入词表..."
                className="cs-input"
                autoComplete="off"
              />
              <button
                type="button"
                onClick={handleAddSupplement}
                disabled={!normalizedQuery || selectedSet.has(normalizedQuery)}
                className="cs-btn cs-btn-secondary cs-kp-add-btn"
              >
                <Plus size={16} />
                <span>{!normalizedQuery || !vocabSet.has(normalizedQuery) ? '加入词表' : '加入'}</span>
              </button>
            </div>

            {inputHint && (
              <div className="cs-kp-hint" role="status" style={{ color: 'var(--color-warning)' }}>
                {inputHint}
              </div>
            )}

            {(visibleSuggestions.length > 0 || canAddCustom) && (
              <div className="cs-kp-suggestions" role="listbox" aria-label="知识点词表匹配项">
                {visibleSuggestions.map((item) => (
                  <button
                    key={item}
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="cs-kp-suggestion-item"
                    onClick={() => handleSelectVocabItem(item)}
                  >
                    <span className="cs-kp-suggestion-name">{item}</span>
                    <span className="cs-kp-suggestion-action">点选加入</span>
                  </button>
                ))}
                {canAddCustom && (
                  <button
                    type="button"
                    className="cs-kp-suggestion-item cs-kp-suggestion-create"
                    onClick={handleAddSupplement}
                  >
                    <span className="cs-kp-suggestion-name">
                      <Plus size={14} aria-hidden="true" />
                      <span>将「{normalizedQuery}」加入词表并选中</span>
                    </span>
                  </button>
                )}
              </div>
            )}

            {normalizedQuery && visibleSuggestions.length === 0 && !canAddCustom && selectedSet.has(normalizedQuery) && (
              <div className="cs-kp-hint">
                「{normalizedQuery}」已在当前已选列表中
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
};
