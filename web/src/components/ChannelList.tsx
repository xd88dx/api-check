import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChannelSummary } from '../types';
import EmptyState from './EmptyState';
import { GripIcon, TrashIcon } from './icons';

interface Props {
  channels: ChannelSummary[] | null;
  loading: boolean;
  onAdd: () => void;
  onEdit: (id: string) => void;
  onDelete: (ch: ChannelSummary) => void;
  onReorder: (ids: string[]) => void;
}

function formatAgo(iso: string | null, t: (k: string) => string): string {
  if (!iso) return t('channel.never');
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return t('catalog.justNow');
  if (min < 60) return `${min} ${t('catalog.minutes')} ${t('catalog.ago')}`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} ${t('catalog.hours')} ${t('catalog.ago')}`;
  return `${Math.floor(hr / 24)} ${t('catalog.days')} ${t('catalog.ago')}`;
}

function ratioClass(ok: number, total: number): string {
  if (total === 0) return 'muted';
  if (ok === total) return 'ok';
  if (ok === 0) return 'bad';
  return 'warn';
}

export default function ChannelList({ channels, loading, onAdd, onEdit, onDelete, onReorder }: Props) {
  const { t } = useTranslation();
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const dragEndedAt = useRef(0);

  const stats = useMemo(() => {
    const list = channels ?? [];
    return {
      channels: list.length,
      keys: list.reduce((n, c) => n + c.enabledKeyCount, 0),
      models: list.reduce((n, c) => n + c.selectedModelCount, 0),
      healthy: list.filter((c) => c.probeOk > 0).length,
    };
  }, [channels]);

  const handleDrop = (targetId: string) => {
    if (!dragId || dragId === targetId || !channels) return;
    const ids = channels.map((c) => c.id);
    const from = ids.indexOf(dragId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    ids.splice(from, 1);
    ids.splice(to, 0, dragId);
    onReorder(ids);
  };

  return (
    <main className="content">
      <div className="content-head">
        <h2>{t('channel.title')}</h2>
        <button type="button" className="primary" onClick={onAdd}>
          {t('channel.add')}
        </button>
      </div>

      {!loading && channels && channels.length > 0 && (
        <div className="stat-grid">
          <div className="stat-card">
            <span className="stat-value">{stats.channels}</span>
            <span className="stat-label">{t('stats.channels')}</span>
          </div>
          <div className="stat-card">
            <span className="stat-value">{stats.keys}</span>
            <span className="stat-label">{t('stats.keys')}</span>
          </div>
          <div className="stat-card">
            <span className="stat-value">{stats.models}</span>
            <span className="stat-label">{t('stats.models')}</span>
          </div>
          <div className="stat-card">
            <span className="stat-value">
              {stats.healthy}
              <small> / {stats.channels}</small>
            </span>
            <span className="stat-label">{t('stats.healthy')}</span>
          </div>
        </div>
      )}

      {loading ? (
        <div className="skeleton-list" aria-label={t('common.loading')} role="status">
          {[0, 1, 2].map((i) => (
            <div className="skeleton-row" key={i}>
              <span className="skeleton skeleton-title" />
              <span className="skeleton skeleton-sub" />
              <span className="skeleton skeleton-pill" />
            </div>
          ))}
        </div>
      ) : channels && channels.length > 0 ? (
        <div className="table-wrap card-table">
          <table className="channel-table">
            <thead>
              <tr>
                <th className="drag-cell" />
                <th>{t('channel.name')}</th>
                <th>{t('channel.enabled')}</th>
                <th>{t('channel.keysCount')}</th>
                <th>{t('channel.models')}</th>
                <th>{t('channel.probe')}</th>
                <th>{t('channel.results')}</th>
                <th>{t('channel.lastTest')}</th>
                <th className="col-ops" />
              </tr>
            </thead>
            <tbody>
              {channels.map((c) => (
                <tr
                  key={c.id}
                  draggable
                  tabIndex={0}
                  className={`${dragId === c.id ? 'dragging' : ''} ${
                    overId === c.id && dragId !== c.id ? 'drop-target' : ''
                  } ${c.enabled ? '' : 'row-disabled'}`}
                  onDragStart={(e) => {
                    setDragId(c.id);
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (overId !== c.id) setOverId(c.id);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    handleDrop(c.id);
                    setDragId(null);
                    setOverId(null);
                  }}
                  onDragEnd={() => {
                    dragEndedAt.current = Date.now();
                    setDragId(null);
                    setOverId(null);
                  }}
                  onClick={() => {
                    if (Date.now() - dragEndedAt.current < 200) return;
                    onEdit(c.id);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onEdit(c.id);
                    }
                  }}
                >
                  <td className="drag-cell" title={t('channel.drag')} onClick={(e) => e.stopPropagation()}>
                    <GripIcon />
                  </td>
                  <td>
                    <span className="row-name">{c.name}</span>
                    <span className="row-sub mono">{c.baseUrl}</span>
                  </td>
                  <td>
                    <span className={`status-pill ${c.enabled ? 'on' : 'off'}`}>
                      {c.enabled ? t('channel.statusOn') : t('channel.statusOff')}
                    </span>
                  </td>
                  <td>
                    <span className="count-pill">
                      {c.enabledKeyCount}/{c.keyCount}
                    </span>
                  </td>
                  <td>
                    <span className="count-pill">
                      {c.selectedModelCount}/{c.modelCount}
                    </span>
                  </td>
                  <td>
                    <span className={`cls-badge cls-${ratioClass(c.probeOk, c.probeTotal)}`}>
                      {c.probeTotal ? `${c.probeOk}/${c.probeTotal}` : '—'}
                    </span>
                  </td>
                  <td>
                    <span className={`cls-badge cls-${ratioClass(c.resultOk, c.resultTotal)}`}>
                      {c.resultTotal ? `${c.resultOk}/${c.resultTotal}` : '—'}
                    </span>
                  </td>
                  <td className="cell-muted">{formatAgo(c.lastTestAt, t)}</td>
                  <td className="col-ops">
                    <button
                      type="button"
                      className="icon-btn danger"
                      title={t('channel.delete')}
                      aria-label={t('channel.delete')}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDelete(c);
                      }}
                    >
                      <TrashIcon />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState text={t('channel.empty')} />
      )}
    </main>
  );
}
