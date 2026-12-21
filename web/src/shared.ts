import type { Cls } from './types';

export const CLS_COLORS: Record<Cls, string> = {
  ok: 'ok',
  unsupported: 'bad',
  auth: 'bad',
  rate_limited: 'warn',
  timeout: 'muted',
  error: 'bad',
};

type T = (k: string, o?: Record<string, unknown>) => string;

export function formatAgo(iso: string | null | undefined, t: T): string {
  if (!iso) return t('channel.never');
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return t('catalog.justNow');
  if (min < 60) return `${min} ${t('catalog.minutes')} ${t('catalog.ago')}`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} ${t('catalog.hours')} ${t('catalog.ago')}`;
  return `${Math.floor(hr / 24)} ${t('catalog.days')} ${t('catalog.ago')}`;
}

export function formatLatency(ms: number, t: T): string {
  return ms < 1000 ? `${ms} ${t('matrix.ms')}` : `${(ms / 1000).toFixed(1)} ${t('matrix.sec')}`;
}

export function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'channel';
}

export function downloadJson(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
