import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError } from '../api';
import type { CellResult, PublicChannel, TaskState } from '../types';
import KeyPanel from './KeyPanel';
import ProbePanel from './ProbePanel';
import CatalogPanel from './CatalogPanel';
import MatrixPanel from './MatrixPanel';
import ConfirmDialog from './ConfirmDialog';

interface Props {
  channel: PublicChannel | null; // null = 新建
  defaultRepeat: number;
  defaultIntervalMs: number;
  onSaved: (id: string) => void | Promise<void>;
  onBack: () => void;
  onError: (msg: string) => void;
  onRefresh: () => Promise<void>;
}

export interface TaskControls {
  task: TaskState | null;
  liveResults: Record<string, Record<string, CellResult>> | null;
  onTaskStarted: (task: TaskState) => void;
  onStop: () => Promise<void>;
}

function firstIssueMessage(err: unknown): string | null {
  if (err instanceof ApiError && err.body.issues && err.body.issues.length > 0) {
    const i = err.body.issues[0]!;
    return `${i.path}: ${i.message}`;
  }
  return null;
}

export default function ChannelEdit({
  channel,
  defaultRepeat,
  defaultIntervalMs,
  onSaved,
  onBack,
  onError,
  onRefresh,
}: Props) {
  const { t } = useTranslation();
  const isNew = channel === null;
  const [name, setName] = useState(channel?.name ?? '');
  const [baseUrl, setBaseUrl] = useState(channel?.baseUrl ?? '');
  const [insecure, setInsecure] = useState(channel?.insecure ?? false);
  const [enabled, setEnabled] = useState(channel?.enabled ?? true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [pendingBack, setPendingBack] = useState(false);

  // 外部刷新（导入/Gist/任务完成）后，未修改的表单同步新值；已修改的不覆盖
  useEffect(() => {
    if (!channel || dirty) return;
    setName(channel.name);
    setBaseUrl(channel.baseUrl);
    setInsecure(channel.insecure);
    setEnabled(channel.enabled);
  }, [channel, dirty]);

  // ---- 统一任务轮询：全页一条，面板按 task.type 各取所需 ----
  const [task, setTask] = useState<TaskState | null>(null);
  const [liveResults, setLiveResults] = useState<Record<
    string,
    Record<string, CellResult>
  > | null>(null);
  const liveCompleted = useRef(-1);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const failures = useRef(0);
  const wasRunning = useRef(false);
  const channelId = channel?.id;

  const poll = useCallback(async () => {
    if (!channelId) return;
    try {
      const { task: tsk, results } = await api.getTask(channelId, liveCompleted.current);
      failures.current = 0;
      setTask(tsk);
      if (results && (tsk?.completed ?? -1) !== liveCompleted.current) {
        liveCompleted.current = tsk?.completed ?? -1;
        setLiveResults(results);
      }
      if (tsk?.running) {
        wasRunning.current = true;
        timer.current = setTimeout(
          () => void poll(),
          document.hidden ? 5000 : 600,
        );
      } else if (wasRunning.current) {
        wasRunning.current = false;
        await onRefresh();
        setLiveResults(null);
        liveCompleted.current = -1;
      }
    } catch {
      // 轮询失败退避重试，不让 UI 永久卡在「运行中」
      failures.current += 1;
      if (failures.current === 3) onError(t('error.load'));
      const delay = Math.min(5000, 1000 * 2 ** Math.min(failures.current, 3));
      timer.current = setTimeout(() => void poll(), delay);
    }
  }, [channelId, onRefresh, onError, t]);

  useEffect(() => {
    if (!channelId) return;
    void poll();
    const onVisible = () => {
      if (!document.hidden && wasRunning.current) void poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [channelId, poll]);

  const onTaskStarted = useCallback(
    (tsk: TaskState) => {
      setTask(tsk);
      wasRunning.current = true;
      if (tsk.type === 'test') {
        liveCompleted.current = -1;
        setLiveResults(null);
      }
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void poll(), 300);
    },
    [poll],
  );

  const onStop = useCallback(async () => {
    if (!channelId) return;
    try {
      await api.stopTask(channelId);
      setTask((prev) => (prev ? { ...prev, stopped: true } : prev));
      void poll();
    } catch {
      onError(t('error.taskStopFailed'));
    }
  }, [channelId, poll, onError, t]);

  const taskControls: TaskControls = { task, liveResults, onTaskStarted, onStop };

  const save = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const payload = { name: name.trim(), baseUrl: baseUrl.trim(), insecure };
      if (isNew) {
        const { channel: created } = await api.createChannel(payload);
        setDirty(false);
        await onSaved(created.id);
      } else {
        await api.updateChannel(channel.id, { ...payload, enabled });
        setDirty(false);
        await onSaved(channel.id);
      }
    } catch (err) {
      const issue = firstIssueMessage(err);
      onError(issue ? `${t('error.validation')} ${issue}` : t('error.save'));
    } finally {
      setSaving(false);
    }
  };

  const markDirty = () => setDirty(true);

  return (
    <main className="content">
      <div className="content-head">
        <h2>{isNew ? t('channel.new') : t('channel.edit')}</h2>
        <button
          type="button"
          className="link"
          onClick={() => (dirty ? setPendingBack(true) : onBack())}
        >
          {t('channel.back')}
        </button>
      </div>
      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label>
          <span>{t('channel.name')}</span>
          <input
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              markDirty();
            }}
            placeholder={t('channel.namePlaceholder')}
            required
          />
        </label>
        <label>
          <span>{t('channel.baseUrl')}</span>
          <input
            value={baseUrl}
            onChange={(e) => {
              setBaseUrl(e.target.value);
              markDirty();
            }}
            placeholder={t('channel.baseUrlPlaceholder')}
            required
            type="url"
            className="mono"
          />
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={insecure}
            onChange={(e) => {
              setInsecure(e.target.checked);
              markDirty();
            }}
          />
          <span>{t('channel.insecure')}</span>
        </label>
        {insecure && <p className="warn">{t('channel.insecureHint')}</p>}
        {!isNew && (
          <label className="checkbox">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => {
                setEnabled(e.target.checked);
                markDirty();
              }}
            />
            <span>{t('channel.enabled')}</span>
          </label>
        )}
        <div className="actions">
          <button type="submit" className="primary" disabled={saving}>
            {t('channel.save')}
          </button>
        </div>
      </form>
      {!isNew && channel && (
        <>
          <nav className="section-nav" aria-label={t('channel.edit')}>
            {(
              [
                ['section-keys', t('key.title')],
                ['section-catalog', t('catalog.title')],
                ['section-probe', t('probe.title')],
                ['section-matrix', t('matrix.title')],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() =>
                  document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                }
              >
                {label}
              </button>
            ))}
          </nav>
          <KeyPanel channel={channel} onError={onError} onRefresh={onRefresh} />
          <CatalogPanel channel={channel} onError={onError} onRefresh={onRefresh} controls={taskControls} />
          <ProbePanel channel={channel} onError={onError} controls={taskControls} />
          <MatrixPanel
            channel={channel}
            defaultRepeat={defaultRepeat}
            defaultIntervalMs={defaultIntervalMs}
            onError={onError}
            onRefresh={onRefresh}
            controls={taskControls}
          />
        </>
      )}
      <ConfirmDialog
        open={pendingBack}
        title={t('form.discardConfirm')}
        onConfirm={() => {
          setPendingBack(false);
          onBack();
        }}
        onCancel={() => setPendingBack(false)}
      />
    </main>
  );
}
