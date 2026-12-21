import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError } from '../api';
import type { PublicChannel, PublicModel } from '../types';
import type { TaskControls } from './ChannelEdit';
import { formatAgo } from '../shared';
import EmptyState from './EmptyState';
import { CopyIcon, PlusIcon, XIcon } from './icons';

interface Props {
  channel: PublicChannel;
  onError: (msg: string) => void;
  onRefresh: () => Promise<void>;
  controls: TaskControls;
}

const RENDER_CAP = 300;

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
    <div
      className={`chip ${m.selected ? 'selected' : ''} ${m.source} ${
        m.source === 'manual' || m.stale ? 'chip-missing' : ''
      }`}
    >
      <input
        type="checkbox"
        checked={m.selected}
        aria-label={m.id}
        onChange={(e) => onToggle(m.id, e.target.checked)}
      />
      <span className="chip-name">{m.id}</span>
      <button
        type="button"
        className="chip-copy"
        title={t('catalog.copyModel')}
        aria-label={t('catalog.copyModel')}
        onClick={() => onCopy(m.id)}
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
          onClick={() => onRemove(m.id)}
        >
          ×
        </button>
      )}
    </div>
  );
});

export default function CatalogPanel({ channel, onError, onRefresh, controls }: Props) {
  const { t } = useTranslation();
  const [manualName, setManualName] = useState('');
  const [filter, setFilter] = useState('');
  const [copiedModelId, setCopiedModelId] = useState<string | null>(null);
  const [renderCap, setRenderCap] = useState(RENDER_CAP);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const task = controls.task;
  const running = task?.running === true && task.type === 'catalog';
  const anyRunning = task?.running === true;
  const lastError =
    task && !task.running && task.type === 'catalog' ? (task.error ?? null) : null;

  useEffect(() => {
    return () => {
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
    };
  }, []);

  useEffect(() => {
    setRenderCap(RENDER_CAP);
  }, [filter, channel.id]);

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

  const refreshCatalog = async () => {
    try {
      const { task: tsk } = await api.startCatalog(channel.id);
      controls.onTaskStarted(tsk);
    } catch (err) {
      if (err instanceof ApiError && err.body.error === 'channel_disabled') {
        onError(t('error.channelDisabled'));
      } else if (err instanceof ApiError && err.status === 409) {
        onError(t('error.taskConflict'));
      } else {
        onError(t('catalog.failed') + (err instanceof Error ? err.message : ''));
      }
    }
  };

  // ---- 勾选串行队列：快速连点按序发送完整集合，旧请求不会覆盖新集合 ----
  const selectedRef = useRef<Set<string>>(
    new Set(channel.models.filter((m) => m.selected).map((m) => m.id)),
  );
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingRef = useRef(0);

  // 服务端数据刷新且无待发勾选时，同步本地勾选基线
  useEffect(() => {
    if (pendingRef.current === 0) {
      selectedRef.current = new Set(
        channel.models.filter((m) => m.selected).map((m) => m.id),
      );
      setOverrides({});
    }
  }, [channel.models]);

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

  const enqueue = useCallback(
    (op: () => Promise<void>) => {
      pendingRef.current += 1;
      queueRef.current = queueRef.current
        .then(op)
        .catch(() => onError(t('error.save')))
        .finally(() => {
          pendingRef.current -= 1;
          if (pendingRef.current === 0) setOverrides({});
        });
      return queueRef.current;
    },
    [onError, t],
  );

  const applySelected = useCallback(
    (nextSelected: Set<string>) => {
      selectedRef.current = new Set(nextSelected);
      const snapshot = [...nextSelected];
      setOverrides(() => {
        const next: Record<string, boolean> = {};
        for (const m of channel.models) next[m.id] = nextSelected.has(m.id);
        return next;
      });
      void enqueue(async () => {
        await api.updateModels(channel.id, { selected: snapshot });
        await onRefresh();
      });
    },
    [channel.id, channel.models, enqueue, onRefresh],
  );

  const toggle = useCallback(
    (id: string, selected: boolean) => {
      const next = new Set(selectedRef.current);
      if (selected) next.add(id);
      else next.delete(id);
      applySelected(next);
    },
    [applySelected],
  );

  const deferredFilter = useDeferredValue(filter);
  const kw = deferredFilter.trim().toLowerCase();
  const visibleModels = useMemo(
    () => (kw ? effectiveModels.filter((m) => m.id.toLowerCase().includes(kw)) : effectiveModels),
    [effectiveModels, kw],
  );

  // 全选/全不选按当前输入同步计算可见集，不吃 deferred 的旧过滤结果
  const visibleNow = useCallback(() => {
    const k = filter.trim().toLowerCase();
    return k ? effectiveModels.filter((m) => m.id.toLowerCase().includes(k)) : effectiveModels;
  }, [effectiveModels, filter]);

  const selectAll = () => {
    const next = new Set(selectedRef.current);
    for (const m of visibleNow()) next.add(m.id);
    applySelected(next);
  };

  const selectNone = () => {
    const next = new Set(selectedRef.current);
    for (const m of visibleNow()) next.delete(m.id);
    applySelected(next);
  };

  const addManual = () => {
    const name = manualName.trim();
    if (!name) return;
    void enqueue(async () => {
      await api.updateModels(channel.id, { addManual: [name] });
      setManualName('');
      await onRefresh();
    });
  };

  const removeModel = useCallback(
    (id: string) => {
      void enqueue(async () => {
        await api.updateModels(channel.id, { removeModels: [id] });
        await onRefresh();
      });
    },
    [channel.id, enqueue, onRefresh],
  );

  const copyModel = useCallback((id: string) => void copyModelId(id), [copyModelId]);
  const catalogAt = channel.state?.catalogAt;
  const shownModels = visibleModels.slice(0, renderCap);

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
          <button type="button" className="ghost" onClick={selectAll}>
            {t('catalog.selectAll')}
          </button>
          <button type="button" className="ghost" onClick={selectNone}>
            {t('catalog.selectNone')}
          </button>
          {running ? (
            <button type="button" className="danger" onClick={() => void controls.onStop()}>
              {t('catalog.stop')}
            </button>
          ) : (
            <button
              type="button"
              className="primary"
              disabled={anyRunning || !channel.enabled}
              onClick={() => void refreshCatalog()}
            >
              {t('catalog.refresh')}
            </button>
          )}
        </div>
      </div>
      {running && (
        <p className="catalog-ts">
          <span className="spinner" aria-hidden="true" /> {t('catalog.refreshing')}
        </p>
      )}
      {lastError && (
        <p className="error">
          {lastError.includes('empty_catalog')
            ? t('catalog.errorEmpty')
            : lastError === 'no key configured'
              ? t('probe.noKey')
              : `${t('catalog.failed')}${lastError}`}
        </p>
      )}
      {catalogAt && (
        <p className="catalog-ts">
          {t('catalog.timestamp')}
          {formatAgo(catalogAt, t)}
        </p>
      )}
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
                addManual();
              }
            }}
          />
          <button
            type="button"
            className="field-btn field-add"
            title={t('catalog.addManual')}
            aria-label={t('catalog.addManual')}
            disabled={!manualName.trim()}
            onClick={addManual}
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
        <>
          <div className="chips">
            {shownModels.map((m) => (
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
          {visibleModels.length > shownModels.length && (
            <div className="actions">
              <button
                type="button"
                className="ghost"
                onClick={() => setRenderCap((c) => c + RENDER_CAP)}
              >
                {t('common.showMore', { n: shownModels.length, total: visibleModels.length })}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
