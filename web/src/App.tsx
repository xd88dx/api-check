import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError, logout, onUnauthorized } from './api';
import { downloadJson } from './shared';
import type { ChannelSummary, PublicChannel, TestDefaults } from './types';
import ChannelList from './components/ChannelList';
import LangSwitcher from './components/LangSwitcher';
import ThemeToggle from './components/ThemeToggle';
import ConfirmDialog from './components/ConfirmDialog';
import LoginModal from './components/LoginModal';
import { BrandIcon } from './components/icons';

const ChannelEdit = lazy(() => import('./components/ChannelEdit'));
const GistModal = lazy(() => import('./components/GistModal'));

type View = { mode: 'list' } | { mode: 'edit'; id: string | null };

function viewFromHash(): View {
  try {
    const m = /^#\/channel\/([^/]+)$/.exec(window.location.hash);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      return { mode: 'edit', id: id === 'new' ? null : id };
    }
  } catch {
    // hash 异常时回落列表
  }
  return { mode: 'list' };
}

function hashFromView(v: View): string {
  if (v.mode === 'edit') {
    return v.id ? `#/channel/${encodeURIComponent(v.id)}` : '#/channel/new';
  }
  return '#/list';
}

const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

export default function App() {
  const { t } = useTranslation();
  const [channels, setChannels] = useState<ChannelSummary[] | null>(null);
  const [detail, setDetail] = useState<PublicChannel | null>(null);
  const [detailError, setDetailError] = useState(false);
  const [testDefaults, setTestDefaults] = useState<TestDefaults | null>(null);
  const [view, setView] = useState<View>(viewFromHash);
  const [error, setError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ChannelSummary | null>(null);
  const [pendingExport, setPendingExport] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);
  const [authRequired, setAuthRequired] = useState<boolean | null>(null);
  const [gistOpen, setGistOpen] = useState(false);
  const [pendingImport, setPendingImport] = useState<unknown | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const importInput = useRef<HTMLInputElement | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const refreshSeq = useRef(0);
  const tRef = useRef(t);
  tRef.current = t;

  // 视图变化写入 hash（产生历史记录，浏览器前进/后退可用）
  useEffect(() => {
    const hash = hashFromView(view);
    if (window.location.hash !== hash) {
      try {
        window.history.pushState(null, '', hash);
      } catch {
        // 忽略（如 file:// 等受限环境）
      }
    }
  }, [view]);

  useEffect(() => {
    const onHash = () => {
      const next = viewFromHash();
      const cur = viewRef.current;
      if (next.mode !== cur.mode || (next.mode === 'edit' && cur.mode === 'edit' && next.id !== cur.id)) {
        setView(next);
      }
    };
    window.addEventListener('hashchange', onHash);
    window.addEventListener('popstate', onHash);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('popstate', onHash);
    };
  }, []);

  const refresh = useCallback(async (target?: View) => {
    const seq = ++refreshSeq.current;
    const v = target ?? viewRef.current;
    try {
      const { channels: list, testDefaults: td, authRequired: ar } = await api.listChannels();
      if (seq !== refreshSeq.current) return;
      setChannels(list);
      setTestDefaults(td);
      setAuthRequired(ar);
      setError(null);
      if (v.mode === 'edit' && v.id) {
        try {
          const { channel } = await api.getChannel(v.id);
          if (seq !== refreshSeq.current) return;
          setDetail(channel);
          setDetailError(false);
        } catch (err) {
          if (seq !== refreshSeq.current) return;
          if (err instanceof ApiError && err.status === 404) {
            setDetail(null);
            setView({ mode: 'list' });
            setNotice(tRef.current('channel.notFound'));
          } else {
            setDetailError(true);
          }
        }
      }
    } catch {
      if (seq === refreshSeq.current) setError(tRef.current('error.load'));
    }
  }, []);

  useEffect(() => {
    onUnauthorized(() => setLoginOpen(true));
    void refresh();
    return () => onUnauthorized(null);
  }, [refresh]);

  // 切换视图时刷新对应数据（返回列表看最新摘要、进编辑页拉详情）
  const firstView = useRef(true);
  useEffect(() => {
    if (firstView.current) {
      firstView.current = false;
      return;
    }
    setDetailError(false);
    void refresh(view);
  }, [view, refresh]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 3000);
    return () => clearTimeout(timer);
  }, [notice]);

  const handleDelete = async () => {
    if (!pendingDelete) return;
    try {
      await api.deleteChannel(pendingDelete.id);
      setPendingDelete(null);
      await refresh();
    } catch {
      setPendingDelete(null);
      setError(t('error.save'));
    }
  };

  const handleExport = async () => {
    setPendingExport(false);
    try {
      const data = await api.exportBackup();
      downloadJson(`api-check_backup_${new Date().toISOString().slice(0, 10)}.json`, data);
    } catch {
      setNotice(t('backup.exportFailed'));
    }
  };

  const handleImportFile = async (file: File) => {
    if (file.size > MAX_IMPORT_BYTES) {
      setNotice(t('backup.importTooLarge'));
      return;
    }
    try {
      const data = JSON.parse(await file.text()) as { config?: { channels?: unknown } };
      if (!Array.isArray(data?.config?.channels)) throw new Error('invalid backup');
      setPendingImport(data);
    } catch {
      setNotice(t('backup.importInvalid'));
    }
  };

  const handleImport = async () => {
    if (pendingImport === null) return;
    try {
      const r = await api.importBackup(pendingImport);
      setPendingImport(null);
      await refresh();
      setNotice(t('backup.imported', { n: r.imported, skipped: r.skipped }));
    } catch {
      setPendingImport(null);
      setNotice(t('backup.importFailed'));
    }
  };

  const handleToggleDeprecated = async (ch: ChannelSummary) => {
    try {
      await api.updateChannel(ch.id, { deprecated: !ch.deprecated });
      await refresh();
    } catch {
      setError(t('error.save'));
      await refresh();
    }
  };

  const handleReorder = async (ids: string[]) => {
    setChannels((cs) => {
      if (!cs) return cs;
      const byId = new Map(cs.map((c) => [c.id, c]));
      return ids.map((id) => byId.get(id)).filter((c): c is ChannelSummary => Boolean(c));
    });
    try {
      await api.reorderChannels(ids);
    } catch {
      setError(t('channel.reorderFailed'));
      await refresh();
    }
  };

  const handleLogout = async () => {
    await logout();
    window.location.reload();
  };

  const editingChannel =
    view.mode === 'edit' && view.id && detail?.id === view.id ? detail : null;

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <h1 className="brand">
            <span className="brand-mark">
              <BrandIcon />
            </span>
            api-check
            <small>{t('app.title')}</small>
          </h1>
          <div className="hd-actions">
            <button type="button" onClick={() => setPendingExport(true)}>
              {t('backup.export')}
            </button>
            <button type="button" onClick={() => importInput.current?.click()}>
              {t('backup.import')}
            </button>
            <button type="button" onClick={() => setGistOpen(true)}>
              {t('gist.open')}
            </button>
            {authRequired === true && (
              <button type="button" onClick={() => void handleLogout()}>
                {t('auth.logout')}
              </button>
            )}
            <ThemeToggle />
            <LangSwitcher />
          </div>
          <input
            ref={importInput}
            type="file"
            accept="application/json,.json"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleImportFile(file);
              e.target.value = '';
            }}
          />
        </div>
      </header>
      <div className="app">
        {authRequired === false && (
          <div className="warning-banner" role="alert">
            {t('settings.noPasswordWarn')}
          </div>
        )}
        {error && (
          <div className="error-banner" role="alert">
            <span>{error}</span>
            <button type="button" className="link" onClick={() => void refresh()}>
              {t('common.retry')}
            </button>
            <button
              type="button"
              className="link"
              aria-label={t('common.clear')}
              onClick={() => setError(null)}
            >
              ×
            </button>
          </div>
        )}
        {view.mode === 'list' ? (
          <ChannelList
            channels={channels}
            loading={channels === null}
            onAdd={() => setView({ mode: 'edit', id: null })}
            onEdit={(id) => setView({ mode: 'edit', id })}
            onDelete={(ch) => setPendingDelete(ch)}
            onToggleDeprecated={(ch) => void handleToggleDeprecated(ch)}
            onReorder={(ids) => void handleReorder(ids)}
          />
        ) : detailError ? (
          <main className="content">
            <p className="error">{t('error.load')}</p>
            <div className="actions">
              <button type="button" className="primary" onClick={() => void refresh()}>
                {t('common.retry')}
              </button>
              <button type="button" className="link" onClick={() => setView({ mode: 'list' })}>
                {t('channel.back')}
              </button>
            </div>
          </main>
        ) : channels === null || (view.id !== null && editingChannel === null) ? (
          <p className="loading-hint">
            <span className="spinner" aria-hidden="true" />
            {t('common.loading')}
          </p>
        ) : (
          <Suspense
            fallback={
              <p className="loading-hint">
                <span className="spinner" aria-hidden="true" />
                {t('common.loading')}
              </p>
            }
          >
            <ChannelEdit
              key={editingChannel?.id ?? 'new'}
              channel={editingChannel}
              defaultRepeat={testDefaults?.repeat ?? 1}
              defaultIntervalMs={testDefaults?.intervalMs ?? 1000}
              onSaved={async (id) => {
                const target: View = { mode: 'edit', id };
                setView(target);
                await refresh(target);
              }}
              onRefresh={() => refresh()}
              onBack={() => setView({ mode: 'list' })}
              onError={(msg) => setError(msg)}
            />
          </Suspense>
        )}
        <ConfirmDialog
          open={pendingDelete !== null}
          title={t('channel.deleteConfirm', { name: pendingDelete?.name ?? '' })}
          onConfirm={handleDelete}
          onCancel={() => setPendingDelete(null)}
        />
        <ConfirmDialog
          open={pendingExport}
          title={t('backup.exportConfirm')}
          onConfirm={handleExport}
          onCancel={() => setPendingExport(false)}
        />
        <ConfirmDialog
          open={pendingImport !== null}
          title={t('backup.importConfirm')}
          onConfirm={handleImport}
          onCancel={() => setPendingImport(null)}
        />
        {gistOpen && (
          <Suspense fallback={null}>
            <GistModal
              open={gistOpen}
              onClose={() => setGistOpen(false)}
              onChanged={() => refresh()}
            />
          </Suspense>
        )}
        <LoginModal
          open={loginOpen}
          onSuccess={() => setLoginOpen(false)}
          onCancel={() => setLoginOpen(false)}
        />
        {notice && (
          <div className="toast" role="status">
            {notice}
          </div>
        )}
      </div>
    </>
  );
}
