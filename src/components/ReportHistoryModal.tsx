import React, { useEffect, useState } from 'react';
import { ArrowLeft, Check, Clock, Copy, FileText, Loader2 } from 'lucide-react';
import { Modal } from './ui/Modal';
import type { ReportMode } from '../lib/deepseek';
import { REPORT_PAGE_SIZE, listReports, type ReportRecord } from '../lib/reports';

export interface ReportHistoryModalProps {
  mode: ReportMode;
  onClose: () => void;
}

const MODE_LABEL: Record<ReportMode, string> = {
  template: '模板反馈',
  plain: '普通反馈',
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

const firstLine = (text: string): string =>
  text
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean) ?? '';

export const ReportHistoryModal: React.FC<ReportHistoryModalProps> = ({ mode, onClose }) => {
  const [reports, setReports] = useState<ReportRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [selected, setSelected] = useState<ReportRecord | null>(null);
  const [showDraft, setShowDraft] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const rows = await listReports(mode);
      if (cancelled) return;
      setReports(rows);
      setHasMore(rows.length >= REPORT_PAGE_SIZE);
      setLoading(false);
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [mode]);

  const handleLoadMore = async () => {
    if (loadingMore || !hasMore || reports.length === 0) return;
    const cursor = reports[reports.length - 1].finalized_at;
    if (!cursor) {
      setHasMore(false);
      return;
    }
    setLoadingMore(true);
    const more = await listReports(mode, cursor);
    setReports((prev) => {
      const seen = new Set(prev.map((item) => item.id));
      return [...prev, ...more.filter((item) => !seen.has(item.id))];
    });
    setHasMore(more.length >= REPORT_PAGE_SIZE);
    setLoadingMore(false);
  };

  const handleCopyDetail = async () => {
    if (!selected) return;
    const content = showDraft ? selected.generated_content : selected.final_content;
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch (err) {
      console.error('Failed to copy history content:', err);
    }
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
        <Clock size={18} />
      </div>
      <span>历史报告</span>
    </div>
  );

  return (
    <Modal isOpen={true} onClose={onClose} title={titleContent} maxWidth="640px">
      {selected ? (
        <div className="cs-history-detail">
          <div className="cs-history-detail-head">
            <button
              type="button"
              onClick={() => {
                setSelected(null);
                setShowDraft(false);
                setCopied(false);
              }}
              className="cs-btn cs-btn-secondary cs-btn-sm"
            >
              <ArrowLeft size={15} />
              <span>返回</span>
            </button>
            <div className="cs-history-detail-actions">
              <button
                type="button"
                onClick={() => {
                  setShowDraft((prev) => !prev);
                  setCopied(false);
                }}
                className="cs-btn cs-btn-secondary cs-btn-sm"
              >
                <FileText size={15} />
                <span>{showDraft ? '查看终稿' : '查看初稿'}</span>
              </button>
              <button
                type="button"
                onClick={handleCopyDetail}
                className={`cs-btn cs-btn-secondary cs-btn-sm${copied ? ' cs-btn-success' : ''}`}
                aria-label={copied ? '已复制到剪贴板' : '复制当前内容'}
              >
                {copied ? (
                  <>
                    <Check size={15} className="cs-pop" />
                    <span>已复制</span>
                  </>
                ) : (
                  <>
                    <Copy size={15} />
                    <span>复制</span>
                  </>
                )}
              </button>
            </div>
          </div>

          <div className="cs-history-detail-meta">
            <span>{selected.student_name || '未填学生'}</span>
            <span>{selected.subject || '未填科目'}</span>
            <span>{MODE_LABEL[selected.mode]}</span>
            <span>v{selected.version}</span>
            <span>{formatTime(selected.finalized_at)}</span>
          </div>

          <pre className="cs-history-content">
            {showDraft ? selected.generated_content : selected.final_content}
          </pre>
        </div>
      ) : loading ? (
        <div className="cs-history-empty">
          <Loader2 size={20} className="cs-spinning" aria-hidden="true" />
          <span>加载中…</span>
        </div>
      ) : reports.length === 0 ? (
        <div className="cs-kp-empty">暂无历史报告</div>
      ) : (
        <div className="cs-history-list">
          {reports.map((report) => (
            <button
              key={report.id}
              type="button"
              className="cs-history-item"
              onClick={() => {
                setSelected(report);
                setShowDraft(false);
                setCopied(false);
              }}
            >
              <div className="cs-history-item-head">
                <span className="cs-history-item-title">
                  {report.student_name || '未填学生'} · {report.subject || '未填科目'}
                </span>
                <span className="cs-history-item-badges">
                  <span>{MODE_LABEL[report.mode]}</span>
                  <span>v{report.version}</span>
                </span>
              </div>
              <div className="cs-history-item-summary">
                {firstLine(report.final_content || report.generated_content) || '（空）'}
              </div>
              <div className="cs-history-item-time">{formatTime(report.finalized_at)}</div>
            </button>
          ))}

          {hasMore && (
            <button
              type="button"
              onClick={handleLoadMore}
              disabled={loadingMore}
              className="cs-btn cs-btn-secondary cs-btn-sm cs-history-more"
            >
              {loadingMore ? (
                <>
                  <Loader2 size={14} className="cs-spinning" />
                  <span>加载中…</span>
                </>
              ) : (
                <span>加载更多</span>
              )}
            </button>
          )}
        </div>
      )}
    </Modal>
  );
};
