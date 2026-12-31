import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, Clock, Copy, Ellipsis, FileDiff, Loader2 } from 'lucide-react';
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

const CHAR_DIFF_CELL_LIMIT = 120000;

type OpType = 'same' | 'del' | 'add';

interface TextOp {
  type: OpType;
  text: string;
}

interface DiffRow {
  kind: OpType;
  text: string;
  segments: TextOp[];
}

interface BuiltDiff {
  rows: DiffRow[];
  addedChars: number;
  removedChars: number;
}

/** 行级 LCS diff：先 del 后 add 成组 */
const lineOps = (a: string[], b: string[]): TextOp[] => {
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = [];
  for (let i = 0; i <= n; i += 1) dp.push(new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const raw: TextOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      raw.push({ type: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      raw.push({ type: 'del', text: a[i] });
      i += 1;
    } else {
      raw.push({ type: 'add', text: b[j] });
      j += 1;
    }
  }
  while (i < n) raw.push({ type: 'del', text: a[i++] });
  while (j < m) raw.push({ type: 'add', text: b[j++] });

  const out: TextOp[] = [];
  let k = 0;
  while (k < raw.length) {
    if (raw[k].type === 'same') {
      out.push(raw[k]);
      k += 1;
      continue;
    }
    const dels: TextOp[] = [];
    const adds: TextOp[] = [];
    while (k < raw.length && raw[k].type !== 'same') {
      (raw[k].type === 'del' ? dels : adds).push(raw[k]);
      k += 1;
    }
    out.push(...dels, ...adds);
  }
  return out;
};

/** 字级 LCS diff（同一段内的具体改动） */
const charOps = (a: string, b: string): TextOp[] => {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0 || n * m > CHAR_DIFF_CELL_LIMIT) {
    return [
      { type: 'same', text: a },
      { type: 'add', text: b },
    ];
  }

  const dp: Uint16Array[] = [];
  for (let i = 0; i <= n; i += 1) dp.push(new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const raw: TextOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      raw.push({ type: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      raw.push({ type: 'del', text: a[i] });
      i += 1;
    } else {
      raw.push({ type: 'add', text: b[j] });
      j += 1;
    }
  }
  while (i < n) raw.push({ type: 'del', text: a[i++] });
  while (j < m) raw.push({ type: 'add', text: b[j++] });
  return raw;
};

const mergeOps = (ops: TextOp[]): TextOp[] => {
  const out: TextOp[] = [];
  for (let k = 0; k < ops.length; k += 1) {
    const last = out[out.length - 1];
    if (last && last.type === ops[k].type) last.text += ops[k].text;
    else out.push({ type: ops[k].type, text: ops[k].text });
  }
  return out;
};

const buildDiff = (gen: string, fin: string): BuiltDiff => {
  const genLines = gen.replace(/\r\n/g, '\n').split('\n');
  const finLines = fin.replace(/\r\n/g, '\n').split('\n');
  const ops = lineOps(genLines, finLines);
  const rows: DiffRow[] = [];
  let addedChars = 0;
  let removedChars = 0;
  let k = 0;

  while (k < ops.length) {
    const op = ops[k];
    if (op.type === 'same') {
      rows.push({ kind: 'same', text: op.text, segments: [] });
      k += 1;
      continue;
    }

    const dels: string[] = [];
    const adds: string[] = [];
    while (k < ops.length && ops[k].type !== 'same') {
      (ops[k].type === 'del' ? dels : adds).push(ops[k].text);
      k += 1;
    }

    const pairs = Math.max(dels.length, adds.length);
    for (let p = 0; p < pairs; p += 1) {
      const d = dels[p];
      const a = adds[p];
      if (d !== undefined && a !== undefined) {
        const c = mergeOps(charOps(d, a));
        for (let q = 0; q < c.length; q += 1) {
          if (c[q].type === 'del') removedChars += c[q].text.length;
          if (c[q].type === 'add') addedChars += c[q].text.length;
        }
        rows.push({ kind: 'del', text: d, segments: c });
        rows.push({ kind: 'add', text: a, segments: c });
      } else if (d !== undefined) {
        removedChars += d.length;
        rows.push({ kind: 'del', text: d, segments: [{ type: 'same', text: d }] });
      } else if (a !== undefined) {
        addedChars += a.length;
        rows.push({ kind: 'add', text: a, segments: [{ type: 'same', text: a }] });
      }
    }
  }

  return { rows, addedChars, removedChars };
};

type DiffItem =
  | { kind: 'row'; index: number }
  | { kind: 'fold'; group: number; count: number; start: number; end: number };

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
  const [showDiff, setShowDiff] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Set<number>>(() => new Set());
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

  const diff = useMemo(() => {
    if (!selected) return null;
    return buildDiff(selected.generated_content || '', selected.final_content || '');
  }, [selected]);

  const diffItems = useMemo<DiffItem[]>(() => {
    if (!diff) return [];
    const rows = diff.rows;
    const n = rows.length;
    const visible = new Array<boolean>(n).fill(false);

    for (let i = 0; i < n; i += 1) {
      if (rows[i].kind !== 'same') {
        visible[i] = true;
        if (i > 0) visible[i - 1] = true;
        if (i < n - 1) visible[i + 1] = true;
      }
    }

    const items: DiffItem[] = [];
    let group = 0;
    let i = 0;
    while (i < n) {
      if (!visible[i]) {
        const start = i;
        while (i < n && !visible[i]) i += 1;
        group += 1;
        items.push({ kind: 'fold', group, count: i - start, start, end: i });
        continue;
      }
      items.push({ kind: 'row', index: i });
      i += 1;
    }
    return items;
  }, [diff]);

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
    const content = selected.final_content;
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch (err) {
      console.error('Failed to copy history content:', err);
    }
  };

  const handleSelectReport = (report: ReportRecord) => {
    setSelected(report);
    setShowDiff(false);
    setExpandedGroups(new Set());
    setCopied(false);
  };

  const handleBackToList = () => {
    setSelected(null);
    setShowDiff(false);
    setExpandedGroups(new Set());
    setCopied(false);
  };

  const handleToggleDiff = () => {
    setShowDiff((prev) => !prev);
    setExpandedGroups(new Set());
    setCopied(false);
  };

  const renderInline = (row: DiffRow): React.ReactNode => {
    if (row.kind === 'same') return row.text;
    return row.segments.map((segment, index) => {
      if (segment.type === 'same') {
        return <React.Fragment key={index}>{segment.text}</React.Fragment>;
      }
      if (segment.type === row.kind) {
        return (
          <mark className="hl" key={index}>
            {segment.text}
          </mark>
        );
      }
      return null;
    });
  };

  const renderDiffRow = (row: DiffRow, index: number) => {
    if (row.kind === 'same') {
      return (
        <div className="cs-history-diff-row cs-history-diff-same" key={index}>
          <span className="cs-history-diff-gutter" />
          <span className="cs-history-diff-code">{row.text}</span>
        </div>
      );
    }
    const marker = row.kind === 'del' ? '−' : '+';
    return (
      <div className={`cs-history-diff-row cs-history-diff-${row.kind}`} key={index}>
        <span className="cs-history-diff-gutter">{marker}</span>
        <span className="cs-history-diff-code">{renderInline(row)}</span>
      </div>
    );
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

  const noChanges = diff ? diff.addedChars === 0 && diff.removedChars === 0 : false;

  return (
    <Modal isOpen={true} onClose={onClose} title={titleContent} maxWidth="640px">
      {selected ? (
        <div className="cs-history-detail">
          <div className="cs-history-detail-head">
            <button
              type="button"
              onClick={handleBackToList}
              className="cs-btn cs-btn-secondary cs-btn-sm"
            >
              <ArrowLeft size={15} />
              <span>返回</span>
            </button>
            <div className="cs-history-detail-actions">
              <button
                type="button"
                onClick={handleToggleDiff}
                className={`cs-btn cs-btn-secondary cs-btn-sm${showDiff ? ' is-on' : ''}`}
                aria-pressed={showDiff}
              >
                <FileDiff size={15} />
                <span>{showDiff ? '查看终稿' : '显示更改'}</span>
              </button>
              <button
                type="button"
                onClick={handleCopyDetail}
                className={`cs-btn cs-btn-secondary cs-btn-sm${copied ? ' cs-btn-success' : ''}`}
                aria-label={copied ? '已复制到剪贴板' : '复制终稿'}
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

          {showDiff && diff ? (
            <div className="cs-history-content cs-history-content--diff">
              {noChanges ? (
                <div className="cs-history-diff-empty">初稿与终稿一致，没有改动</div>
              ) : (
                <>
                  <div className="cs-history-diff-bar">
                    <span className="cs-history-diff-path">
                      <span>初稿</span>
                      <ArrowRight size={12} className="cs-history-diff-arrow" aria-hidden="true" />
                      <span>终稿</span>
                    </span>
                    <span className="cs-history-diff-stat">
                      <span className="cs-history-diff-stat-add">+{diff.addedChars}</span>
                      <span className="cs-history-diff-stat-del">−{diff.removedChars}</span>
                    </span>
                  </div>
                  <div className="cs-history-diff-body">
                    {diffItems.map((item) => {
                      if (item.kind === 'fold') {
                        if (expandedGroups.has(item.group)) {
                          return diff.rows
                            .slice(item.start, item.end)
                            .map((row, offset) => renderDiffRow(row, item.start + offset));
                        }
                        return (
                          <button
                            key={`fold-${item.group}`}
                            type="button"
                            className="cs-history-diff-fold"
                            onClick={() =>
                              setExpandedGroups((prev) => {
                                const next = new Set(prev);
                                next.add(item.group);
                                return next;
                              })
                            }
                          >
                            <Ellipsis size={14} className="cs-history-diff-fold-dots" aria-hidden="true" />
                            <span>已省略 {item.count} 行未改动</span>
                            <span className="cs-history-diff-fold-btn">展开</span>
                          </button>
                        );
                      }
                      return renderDiffRow(diff.rows[item.index], item.index);
                    })}
                  </div>
                </>
              )}
            </div>
          ) : (
            <pre className="cs-history-content">{selected.final_content}</pre>
          )}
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
              onClick={() => handleSelectReport(report)}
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
