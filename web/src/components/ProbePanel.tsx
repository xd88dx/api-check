import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError } from '../api';
import type { PublicChannel, PublicProbeResult } from '../types';
import type { TaskControls } from './ChannelEdit';
import { CLS_COLORS, formatLatency } from '../shared';
import EmptyState from './EmptyState';

interface Props {
  channel: PublicChannel;
  onError: (msg: string) => void;
  controls: TaskControls;
}

const PROTOCOLS = ['openai', 'responses', 'anthropic', 'gemini'];

export default function ProbePanel({ channel, onError, controls }: Props) {
  const { t } = useTranslation();
  const [probeModel, setProbeModel] = useState('');
  const task = controls.task;
  const running = task?.running === true && task.type === 'probe';
  const anyRunning = task?.running === true;
  const lastError = task && !task.running && task.type === 'probe' ? (task.error ?? null) : null;

  const run = async () => {
    try {
      const model = probeModel.trim();
      const { task: tsk } = await api.startProbe(channel.id, model ? { model } : {});
      controls.onTaskStarted(tsk);
    } catch (err) {
      if (err instanceof ApiError && err.body.error === 'channel_disabled') {
        onError(t('error.channelDisabled'));
      } else if (err instanceof ApiError && err.status === 409) {
        onError(t('error.taskConflict'));
      } else {
        onError(t('probe.failed') + (err instanceof Error ? err.message : ''));
      }
    }
  };

  const probe = channel.state?.probe;

  return (
    <section className="probe-panel" id="section-probe">
      <div className="content-head">
        <h3>{t('probe.title')}</h3>
        {running ? (
          <button type="button" className="danger" onClick={() => void controls.onStop()}>
            {t('probe.stop')}
          </button>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={anyRunning || !channel.enabled}
            onClick={() => void run()}
          >
            {t('probe.run')}
          </button>
        )}
      </div>
      {running && (
        <p className="catalog-ts">
          <span className="spinner" aria-hidden="true" /> {t('probe.running')}
        </p>
      )}
      {lastError && (
        <p className="error">
          {lastError === 'no key configured'
            ? t('probe.noKey')
            : `${t('probe.failed')}${lastError}`}
        </p>
      )}
      <div className="probe-model-input">
        <input
          value={probeModel}
          onChange={(e) => setProbeModel(e.target.value)}
          placeholder={t('probe.modelPlaceholder')}
          className="mono"
        />
        <span className="probe-model-hint">{t('probe.modelHint')}</span>
      </div>
      <div className="probe-grid">
      {PROTOCOLS.map((proto) => {
        const r: PublicProbeResult | undefined = probe?.[proto];
        if (!r) {
          return (
            <div key={proto} className="probe-row">
              <span className="probe-proto">{proto}</span>
              <span className="cls-badge cls-muted">{t('probe.notRun')}</span>
            </div>
          );
        }
        const color = CLS_COLORS[r.cls];
        return (
          <div key={proto} className="probe-row">
            <span className="probe-proto">
              {proto}
              {r.model && <span className="probe-model">{t('probe.via')} {r.model}</span>}
            </span>
            <span className={`cls-badge cls-${color}`}>{t(`cls.${r.cls}`)}</span>
            <code className="probe-url" title={r.rawSnippet}>{r.url}</code>
            <span className="probe-http">{r.httpStatus ?? '—'}</span>
            <span className="probe-latency">{formatLatency(r.latencyMs, t)}</span>
          </div>
        );
      })}
      </div>
      {!probe && !running && <EmptyState text={t('probe.noResult')} />}
    </section>
  );
}
