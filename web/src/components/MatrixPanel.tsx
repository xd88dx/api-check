import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError } from '../api';
import type { PublicChannel, Cls } from '../types';
import type { TaskControls } from './ChannelEdit';
import { CLS_COLORS, downloadJson, formatLatency, sanitizeFilename } from '../shared';
import EmptyState from './EmptyState';

interface Props {
  channel: PublicChannel;
  defaultRepeat: number; // M5：testDefaults.repeat
  defaultIntervalMs: number; // M6 §13.5：testDefaults.intervalMs
  onError: (msg: string) => void;
  onRefresh: () => Promise<void>;
  controls: TaskControls;
}

function formatTimestamp(iso: string, t: (k: string) => string): string {
  const d = new Date(iso);
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (t('matrix.dateOrder') === 'MDY') {
    return `${mo}/${day}/${y} ${hh}:${mm}`;
  }
  return `${y}-${mo}-${day} ${hh}:${mm}`;
}

const RENDER_CAP = 200;

export default function MatrixPanel({ channel, defaultRepeat, defaultIntervalMs, onError, onRefresh, controls }: Props) {
  const { t } = useTranslation();
  const [diffOpen, setDiffOpen] = useState(false);
  const [repeat, setRepeat] = useState(String(defaultRepeat));
  const [intervalMs, setIntervalMs] = useState(String(defaultIntervalMs));
  const [validityMinutes, setValidityMinutes] = useState(0);
  const [multiKey, setMultiKey] = useState(false);
  const [renderCap, setRenderCap] = useState(RENDER_CAP);
  const editedRef = useRef(false);

  // 默认值外部变化（上一轮保存后刷新）且用户未编辑时同步
  useEffect(() => {
    if (!editedRef.current) {
      setRepeat(String(defaultRepeat));
      setIntervalMs(String(defaultIntervalMs));
    }
  }, [defaultRepeat, defaultIntervalMs]);

  useEffect(() => {
    setRenderCap(RENDER_CAP);
  }, [channel.id]);

  const task = controls.task;
  const running = task?.running === true && task.type === 'test';
  const anyRunning = task?.running === true;
  const lastError = task && !task.running && task.type === 'test' ? (task.error ?? null) : null;
  const liveResults = controls.liveResults;

  const selectedModels = useMemo(() => channel.models.filter((m) => m.selected), [channel.models]);
  const enabledKeys = useMemo(() => channel.keys.filter((k) => k.enabled), [channel.keys]);
  const results = liveResults ?? channel.state?.results;
  const currentCells = useMemo(() => {
    const cells = task?.currents?.length ? task.currents : task?.current ? [task.current] : [];
    return new Set(cells.map((c) => `${c.modelId}\u0000${c.keyId}`));
  }, [task?.currents, task?.current]);

  const run = async () => {
    try {
      const r = Math.min(10, Math.max(1, Math.round(Number(repeat)) || 1));
      const iv = Math.min(600000, Math.max(0, Math.round(Number(intervalMs)) || 0));
      setRepeat(String(r));
      setIntervalMs(String(iv));
      editedRef.current = false;
      const { task: tsk } = await api.startTest(channel.id, {
        repeat: r, intervalMs: iv, keyScope: multiKey ? 'all' : 'first', ...(validityMinutes > 0 ? { skipFreshMinutes: validityMinutes } : {}),
      });
      controls.onTaskStarted(tsk);
    } catch (err) {
      if (err instanceof ApiError && err.body.error === 'channel_disabled') {
        onError(t('error.channelDisabled'));
      } else if (err instanceof ApiError) {
        if (err.status === 409 && err.body.error === 'probe_first') onError(t('matrix.probeFirst'));
        else if (err.status === 409) onError(t('error.taskConflict'));
        else onError(t('matrix.failed') + (err.body.error ?? ''));
      } else {
        onError(t('matrix.failed') + (err instanceof Error ? err.message : ''));
      }
    }
  };

  // 「只选可用」diff：按最近一次矩阵结果，ok/rate_limited 模型保留，其余取消勾选
  const diff = useMemo(() => {
    const keep = new Set<string>();
    for (const m of selectedModels) {
      const row = results?.[m.id];
      if (!row) continue;
      const enabledIds = new Set(enabledKeys.map((k) => k.id));
      if (
        Object.entries(row).some(
          ([keyId, c]) => enabledIds.has(keyId) && (c.cls === 'ok' || c.cls === 'rate_limited'),
        )
      ) {
        keep.add(m.id);
      }
    }
    const toUncheck = selectedModels.filter((m) => !keep.has(m.id)).map((m) => m.id);
    return { keep: Array.from(keep), toUncheck };
  }, [selectedModels, enabledKeys, results]);

  const applyAvailable = async () => {
    try {
      await api.updateModels(channel.id, { selected: diff.keep });
      setDiffOpen(false);
      await onRefresh();
    } catch {
      onError(t('error.save'));
    }
  };

  const exportChannel = async () => {
    try {
      const payload = await api.exportChannel(channel.id);
      downloadJson(
        `api-check-export-${sanitizeFilename(channel.name)}-${new Date().toISOString().slice(0, 10)}.json`,
        payload,
      );
    } catch {
      onError(t('matrix.exportFailed'));
    }
  };

  const summary = useMemo(() => {
    let ok = 0;
    let total = 0;
    let latencySum = 0;
    for (const m of selectedModels) {
      for (const k of enabledKeys) {
        const cell = results?.[m.id]?.[k.id];
        if (!cell) continue;
        total++;
        if (cell.cls === 'ok') {
          ok++;
          latencySum += cell.latencyMs;
        }
      }
    }
    return { ok, total, avgMs: ok ? Math.round(latencySum / ok) : null };
  }, [selectedModels, enabledKeys, results]);

  const progress = useMemo(() => {
    const total = task?.total ?? 0;
    // 并发下以已完成格数为准（current.index 会跳动/回退）
    const idx = task?.completed ?? task?.current?.index ?? (task?.running ? 0 : total);
    return { idx, total };
  }, [task]);

  return (
    <section className="matrix-panel" id="section-matrix">
      <div className="content-head">
        <h3>{t('matrix.title')}</h3>
        <div className="catalog-actions">
          <button
            type="button"
            className="ghost"
            onClick={() => setDiffOpen((v) => !v)}
            disabled={anyRunning || selectedModels.length === 0}
          >
            {t('matrix.selectAvailable')}
          </button>
          <button type="button" className="ghost" onClick={() => void exportChannel()} disabled={anyRunning}>
            {t('matrix.export')}
          </button>
          {running ? (
            <button type="button" className="danger" onClick={() => void controls.onStop()}>
              {t('matrix.stop')}
            </button>
          ) : (
            <button
              type="button"
              className="primary"
              onClick={() => void run()}
              disabled={anyRunning || !channel.enabled || selectedModels.length === 0 || enabledKeys.length === 0}
            >
              {t('matrix.run')}
            </button>
          )}
        </div>
      </div>

      {running && task && (
        <div className="matrix-progress">
          <span>{t('matrix.progress', { n: Math.min(progress.idx, progress.total), total: progress.total })}</span>
          <div className="progress-track">
            <div
              className="progress-fill"
              style={{ width: `${progress.total ? (progress.idx / progress.total) * 100 : 0}%` }}
            />
          </div>
        </div>
      )}
      {lastError && (
        <p className="error">
          {lastError === 'probe_first'
            ? t('matrix.probeFirst')
            : lastError === 'no_enabled_keys'
              ? t('matrix.noKey')
              : lastError === 'no_selected_models'
                ? t('matrix.noModel')
                : `${t('matrix.failed')}${lastError}`}
        </p>
      )}
      {selectedModels.length === 0 ? (
        <EmptyState text={t('matrix.noModel')} />
      ) : enabledKeys.length === 0 ? (
        <EmptyState text={t('matrix.noKey')} />
      ) : null}
      <div className="matrix-controls">
        <label className="matrix-repeat">
          <span>{t('matrix.repeat')}</span>
          <input
            type="number"
            min={1}
            max={10}
            value={repeat}
            onChange={(e) => {
              setRepeat(e.target.value);
              editedRef.current = true;
            }}
            onBlur={() =>
              setRepeat(String(Math.min(10, Math.max(1, Math.round(Number(repeat)) || 1))))
            }
            disabled={running}
          />
          <span className="matrix-repeat-hint">{t('matrix.repeatHint')}</span>
        </label>
        <label className="matrix-repeat">
          <span>{t('matrix.interval')}</span>
          <input
            type="number"
            min={0}
            step={100}
            value={intervalMs}
            onChange={(e) => {
              setIntervalMs(e.target.value);
              editedRef.current = true;
            }}
            onBlur={() =>
              setIntervalMs(
                String(Math.min(600000, Math.max(0, Math.round(Number(intervalMs)) || 0))),
              )
            }
            disabled={running}
          />
          <span className="matrix-repeat-hint">{t('matrix.intervalHint')}</span>
        </label>
        <label className="matrix-repeat">
          <span>{t('matrix.validity')}</span>
          <select
            value={validityMinutes}
            onChange={(e) => setValidityMinutes(Number(e.target.value))}
            disabled={running}
          >
            <option value={0}>{t('matrix.validityOff')}</option>
            <option value={30}>{t('matrix.validity30m')}</option>
            <option value={60}>{t('matrix.validity1h')}</option>
            <option value={180}>{t('matrix.validity3h')}</option>
            <option value={360}>{t('matrix.validity6h')}</option>
            <option value={720}>{t('matrix.validity12h')}</option>
          </select>
          <span className="matrix-repeat-hint">{t('matrix.validityHint')}</span>
        </label>
        <label className="matrix-repeat">
          <span>{t('matrix.multiKey')}</span>
          <input
            type="checkbox"
            checked={multiKey}
            onChange={(e) => setMultiKey(e.target.checked)}
            disabled={running}
          />
        </label>
      </div>

      {summary.total > 0 && (
        <div className="matrix-summary">
          <span className={`cls-badge cls-${summary.ok === summary.total ? 'ok' : summary.ok ? 'warn' : 'bad'}`}>
            {t('matrix.summaryOk', { n: summary.ok, total: summary.total })}
          </span>
          {summary.avgMs !== null && (
            <span className="matrix-summary-avg">{t('matrix.summaryAvg', { ms: summary.avgMs })}</span>
          )}
        </div>
      )}
      <div className="matrix-legend">
        <span className="matrix-legend-label">{t('matrix.legend')}</span>
        {(['ok', 'rate_limited', 'auth', 'timeout', 'unsupported', 'error'] as Cls[]).map((c) => (
          <span key={c} className={`cls-badge cls-${CLS_COLORS[c]}`}>
            {t(`matrix.cls.${c}`)}
          </span>
        ))}
      </div>

      {diffOpen && (
        <div className="matrix-diff">
          {diff.toUncheck.length > 0 ? (
            <ul>
              <li>{t('matrix.diffUncheck')}：{diff.toUncheck.join(', ')}</li>
              <li>{t('matrix.diffKeep')}：{diff.keep.length > 0 ? diff.keep.join(', ') : t('matrix.diffNone')}</li>
            </ul>
          ) : (
            <p>{t('matrix.diffAllOk')}</p>
          )}
          <div className="actions">
            <button type="button" className="primary" disabled={diff.toUncheck.length === 0} onClick={() => void applyAvailable()}>
              {t('matrix.apply')}
            </button>
            <button type="button" className="link" onClick={() => setDiffOpen(false)}>
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}

      {selectedModels.length > 0 && enabledKeys.length > 0 && (
        <div className="table-scroll">
        <table className="matrix-table">
          <thead>
            <tr>
              <th>{t('matrix.model')}</th>
              {enabledKeys.map((k) => (
                <th key={k.id}>{t('matrix.keyCol', { label: k.label })}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {selectedModels.slice(0, renderCap).map((m) => (
              <tr key={m.id}>
                <th className="matrix-model" title={m.id}>{m.id}</th>
                {enabledKeys.map((k) => {
                  const cell = results?.[m.id]?.[k.id];
                  const isCurrent = currentCells.has(`${m.id}\u0000${k.id}`);
                  const repeats = cell?.repeats;
                  // M7 §14：色块按最终 cls；有重试经历附标注（成功=重试 K 次后成功，全败=重试 N 次均失败）
                  const color = cell ? CLS_COLORS[cell.cls] : '';
                  const success = cell ? cell.cls === 'ok' || cell.cls === 'rate_limited' : false;
                  const retryNote = repeats && repeats.length > 1
                    ? success
                      ? t('matrix.retrySuccess', { n: repeats.length - 1 })
                      : t('matrix.retryAllFail', { n: repeats.length })
                    : null;
                  const tooltip = repeats && repeats.length > 1
                    ? repeats.map((r, i) => `#${i + 1} ${t(`matrix.cls.${r.cls}`)} · ${formatLatency(r.latencyMs, t)}${r.httpStatus !== null ? ` · ${r.httpStatus}` : ''}`).join('\n')
                    : cell?.rawSnippet;
                  return (
                    <td
                      key={k.id}
                      className={`matrix-cell ${color ? `cell-${color}` : ''} ${isCurrent ? 'matrix-cell-current' : ''}`}
                      title={tooltip}
                    >
                      {cell ? (
                        <span className="matrix-cell-inner">
                          <span className={`cls-badge cls-${color}`}>
                            {t(`matrix.cls.${cell.cls}`)}
                          </span>
                          <span className="matrix-cell-meta">
                            {formatLatency(cell.latencyMs, t)}
                            {cell.httpStatus !== null && cell.cls !== 'ok' ? ` · ${cell.httpStatus}` : ''}
                            {retryNote ? ` · ${retryNote}` : ''}
                          </span>
                        </span>
                      ) : isCurrent ? (
                        <span className="matrix-running">…</span>
                      ) : null}
                                          </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
      {selectedModels.length > renderCap && (
        <div className="actions">
          <button type="button" className="ghost" onClick={() => setRenderCap((c) => c + RENDER_CAP)}>
            {t('common.showMore', { n: Math.min(renderCap, selectedModels.length), total: selectedModels.length })}
          </button>
        </div>
      )}
      {channel.state?.lastTestAt && <p className="catalog-ts">{t('matrix.lastTestAt')}{formatTimestamp(channel.state.lastTestAt, t)}</p>}
    </section>
  );
}
