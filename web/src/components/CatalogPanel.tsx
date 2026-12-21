import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError } from '../api';
import type { PublicChannel, PublicModel, TaskState } from '../types';
import EmptyState from './EmptyState';
import { CopyIcon, PlusIcon, XIcon } from './icons';

interface Props {
  channel: PublicChannel;
  onError: (msg: string) => void;
  onRefresh: () => Promise<void>;
}

function formatAgo(iso: string, t: (k: string, o?: Record<string, unknown>) => string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return t('catalog.justNow');
  if (min < 60) return `${min} ${t('catalog.minutes')} ${t('catalog.ago')}`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} ${t('catalog.hours')} ${t('catalog.ago')}`;
  const d = Math.floor(hr / 24);
  return `${d} ${t('catalog.days')} ${t('catalog.ago')}`;
}

/** 单个模型 chip，memo 后过滤输入/轮询重渲染时未变化的 chip 不重绘 */
const ModelChip = memo(function ModelChip({
  m,
  copied,
  onToggle,
  onCopy,
  onRemove,
}: {
  m: PublicModel;
  copied: boolean;
  onToggle: (id: string, selected: boolean) => void;
  onCopy: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <label
      className={`chip ${m.selected ? 'selected' : ''} ${m.source} ${
        m.source === 'manual' || m.stale ? 'chip-missing' : ''
      }`}
    >
      <input
        type="checkbox"
        checked={m.selected}
        onChange={(e) => onToggle(m.id, e.target.checked)}
      />
      <span className="chip-name">{m.id}</span>
      <button
        type="button"
        className="chip-copy"
        title={t('catalog.copyModel')}
        aria-label={t('catalog.copyModel')}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onCopy(m.id);
        }}
      >
        <CopyIcon size={12} />
      </button>
      {copied && <span className="chip-copied">{t('common.copied')}</span>}
      {m.contextHint && <span className="chip-hint">{m.contextHint}</span>}
      {(m.source === 'manual' || m.stale) && (
        <button
          type="button"
          className="chip-x"
          title={t('catalog.removeModel')}
          aria-label={t('catalog.removeModel')}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onRemove(m.id);
          }}
        >
          ×
        </button>
      )}
    </label>
  );
});

export default function CatalogPanel({ channel, onError, onRefresh }: Props) {
  const { t } = useTranslation();
  const [task, setTask] = useState<TaskState | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [manualName, setManualName] = useState('');
  const [filter, setFilter] = useState(''); // §12.3：客户端关键字过滤（大小写不敏感子串）
  // M6 §13.4：chip 复制反馈（自动消失）
  const [copiedModelId, setCopiedModelId] = useState<string | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
    };
  }, []);

  const copyModelId = useCallback(
    async (id: string) => {
      try {
        await navigator.clipboard.writeText(id);
        setCopiedModelId(id);
        if (copiedTimer.current) clearTimeout(copiedTimer.current);
        copiedTimer.current = setTimeout(() => setCopiedModelId(null), 1500);
      } catch {
        onError(t('catalog.copyFailed'));
      }
    },
    [onError, t],
  );

  const poll = useCallback(async () => {
    try {
      const { task: tsk } = await api.getTask(channel.id);
      setTask(tsk);
      if (tsk?.running) {
        timer.current = setTimeout(() => void poll(), 800);
      } else if (tsk && !tsk.running) {
        if (tsk.error) setLastError(tsk.error);
        await onRefresh();
      }
    } catch {
      /* ignore */
    }
  }, [channel.id, onRefresh]);

  // M5 G6 加固：挂载时若已有运行中任务恢复轮询
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { task: tsk } = await api.getTask(channel.id);
        if (cancelled) return;
        if (tsk?.running) {
          setTask(tsk);
          timer.current = setTimeout(() => void poll(), 800);
        }
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [channel.id, poll]);

  const refresh = async () => {
    setLastError(null);
    try {
      const { task: tsk } = await api.startCatalog(channel.id);
      setTask(tsk);
      await poll();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) onError(t('error.taskConflict'));
      else onError(t('catalog.failed') + (err instanceof Error ? err.message : ''));
    }
  };

  // 乐观勾选：点击立即变色，接口+全量刷新在后台完成；失败回滚并报错。
  // overrides 覆盖在服务端数据之上，刷新回来后清除对应项。
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const effectiveModels = useMemo(
    () =>
      Object.keys(overrides).length === 0
        ? channel.models
        : channel.models.map((m) =>
            m.id in overrides && overrides[m.id] !== m.selected
              ? { ...m, selected: overrides[m.id]! }
              : m,
          ),
    [channel.models, overrides],
  );
  const effectiveRef = useRef(effectiveModels);
  effectiveRef.current = effectiveModels;

  // 过滤只影响展示，不影响勾选状态/手动添加/重取（§12.3）。
  // deferred 让输入框先响应、列表过滤稍后跟上，模型多时打字不卡。
  const deferredFilter = useDeferredValue(filter);
  const kw = deferredFilter.trim().toLowerCase();
  const visibleModels = useMemo(
    () => (kw ? effectiveModels.filter((m) => m.id.toLowerCase().includes(kw)) : effectiveModels),
    [effectiveModels, kw],
  );

  const applySelected = useCallback(
    async (nextSelected: Set<string>, touched: string[]) => {
      setOverrides((prev) => {
        const next = { ...prev };
        for (const id of touched) next[id] = nextSelected.has(id);
        return next;
      });
      try {
        await api.updateModels(channel.id, { selected: [...nextSelected] });
        await onRefresh();
      } catch {
        onError(t('error.save'));
      } finally {
        setOverrides((prev) => {
          const next = { ...prev };
          for (const id of touched) delete next[id];
          return next;
        });
      }
    },
    [channel.id, onRefresh, onError, t],
  );

  const toggle = useCallback(
    (id: string, selected: boolean) => {
      const next = new Set(effectiveRef.current.filter((m) => m.selected).map((m) => m.id));
      if (selected) next.add(id);
      else next.delete(id);
      void applySelected(next, [id]);
    },
    [applySelected],
  );

  // 筛选生效时，全选/全不选只作用于当前可见（筛选结果）的模型，范围外勾选保持不变
  const selectAll = async () => {
    const selected = new Set(effectiveModels.filter((m) => m.selected).map((m) => m.id));
    for (const m of visibleModels) selected.add(m.id);
    await applySelected(selected, visibleModels.map((m) => m.id));
  };

  const selectNone = async () => {
    const visible = new Set(visibleModels.map((m) => m.id));
    await applySelected(
      new Set(effectiveModels.filter((m) => m.selected && !visible.has(m.id)).map((m) => m.id)),
      visibleModels.map((m) => m.id),
    );
  };

  const addManual = async () => {
    const name = manualName.trim();
    if (!name) return;
    setManualName('');
    await api.updateModels(channel.id, { addManual: [name] });
    await onRefresh();
  };

  const removeModel = useCallback(
    (id: string) => {
      void (async () => {
        await api.updateModels(channel.id, { removeModels: [id] });
        await onRefresh();
      })();
    },
    [channel.id, onRefresh],
  );

  const copyModel = useCallback((id: string) => void copyModelId(id), [copyModelId]);

  const running = task?.running === true;
  const catalogAt = channel.state?.catalogAt;

  return (
    <section className="catalog-panel" id="section-catalog">
      <div className="content-head">
        <h3>
          {t('catalog.title')}
          {channel.models.length > 0 && (
            <span className="panel-count">
              {t('catalog.selectedCount', {
                n: effectiveModels.filter((m) => m.selected).length,
                total: channel.models.length,
              })}
            </span>
          )}
        </h3>
        <div className="catalog-actions">
          <button type="button" className="ghost" onClick={() => void selectAll()}>{t('catalog.selectAll')}</button>
          <button type="button" className="ghost" onClick={() => void selectNone()}>{t('catalog.selectNone')}</button>
          <button type="button" className="primary" disabled={running} onClick={() => void refresh()}>
            {running && <span className="spinner" aria-hidden="true" />}
            {running ? t('catalog.refreshing') : t('catalog.refresh')}
          </button>
        </div>
      </div>
      {lastError && (
        <p className="error">
          {lastError.includes('empty_catalog')
            ? t('catalog.errorEmpty')
            : `${t('catalog.failed')}${lastError}`}
        </p>
      )}
      {catalogAt && (
        <p className="catalog-ts">{t('catalog.timestamp')}{formatAgo(catalogAt, t)}</p>
      )}
      {/* M6 §13.3：手动添加组在左、过滤框在右，同一行 */}
      <div className="catalog-add">
        <div className="field-wrap catalog-filter-wrap">
          <input
            className="catalog-filter"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t('catalog.filterPlaceholder')}
          />
          {filter && (
            <button
              type="button"
              className="field-btn field-clear"
              title={t('common.clear')}
              aria-label={t('common.clear')}
              onClick={() => setFilter('')}
            >
              <XIcon size={13} />
            </button>
          )}
        </div>
        <div className="field-wrap catalog-add-manual">
          <input
            value={manualName}
            onChange={(e) => setManualName(e.target.value)}
            placeholder={t('catalog.addManualPlaceholder')}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void addManual();
              }
            }}
          />
          <button
            type="button"
            className="field-btn field-add"
            title={t('catalog.addManual')}
            aria-label={t('catalog.addManual')}
            disabled={!manualName.trim()}
            onClick={() => void addManual()}
          >
            <PlusIcon size={14} />
          </button>
        </div>
      </div>
      {channel.models.length === 0 ? (
        <EmptyState text={t('catalog.empty')} />
      ) : visibleModels.length === 0 ? (
        <EmptyState text={t('catalog.noMatch')} />
      ) : (
        <div className="chips">
          {visibleModels.map((m) => (
            <ModelChip
              key={m.id}
              m={m}
              copied={copiedModelId === m.id}
              onToggle={toggle}
              onCopy={copyModel}
              onRemove={removeModel}
            />
          ))}
        </div>
      )}
    </section>
  );
}
