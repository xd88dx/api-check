// 共享限速器：按「上游 origin + 密钥指纹」记账，跨任务/跨渠道保留。
// 目录、探测、矩阵共用同一节流队列，探测四协议不再并行突发；
// 撞 429 自动拉长间隔（自适应），连续成功再缓慢缩短回用户设定值。
// 只推迟请求、不增加请求数，对每分钟限额型上游无副作用。
import { createHash } from 'node:crypto';

export interface RateGate {
  beforeSend: () => Promise<void>;
  onSent: () => void;
  noteResult: (status: number | null, headers?: Record<string, string>) => void;
  /** 当前生效间隔（用户设定与自适应学习值的较大者） */
  effectiveIntervalMs: () => number;
}

const MAX_ADAPTIVE_MS = 120000;
const MIN_429_INTERVAL_MS = 5000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((r) => {
    if (signal?.aborted || ms <= 0) return r();
    const timer = setTimeout(r, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); r(); }, { once: true });
  });
}

/** 解析 Retry-After（秒数或 HTTP 日期），无/非法返回 null */
export function parseRetryAfterMs(
  headers: Record<string, string> | undefined,
  now = Date.now(),
): number | null {
  const raw = headers?.['retry-after'];
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, MAX_ADAPTIVE_MS);
  const at = Date.parse(raw);
  if (!Number.isNaN(at)) return Math.max(0, Math.min(at - now, MAX_ADAPTIVE_MS));
  return null;
}

class Limiter {
  nextStart = 0;
  lastSent = 0;
  chain: Promise<void> = Promise.resolve();
  adaptiveMs: number;
  successStreak = 0;
  onAdapt?: (adaptiveMs: number) => void;

  constructor(seedMs: number) {
    this.adaptiveMs = Math.max(0, Math.min(seedMs || 0, MAX_ADAPTIVE_MS));
  }

  effective(baseMs: number): number {
    return Math.max(baseMs, this.adaptiveMs);
  }

  async waitTurn(baseMs: number, signal?: AbortSignal): Promise<void> {
    const interval = this.effective(baseMs);
    if (interval <= 0) return;
    let wait = 0;
    const turn = this.chain.then(() => {
      const now = Date.now();
      wait = Math.max(0, this.nextStart - now);
      this.nextStart = Math.max(now, this.nextStart) + interval;
    });
    this.chain = turn.catch(() => {});
    await turn;
    if (wait > 0) await sleep(wait, signal);
    // 按实际发出时刻校正，冷连接握手不让服务端侧间隔缩水
    const earliest = this.lastSent ? this.lastSent + interval : 0;
    const remain = earliest - Date.now();
    if (remain > 0) await sleep(remain, signal);
  }

  noteResult(baseMs: number, status: number | null, headers?: Record<string, string>): void {
    if (status === 429) {
      const retryAfter = parseRetryAfterMs(headers);
      // 上游给了 Retry-After 就以它为准（不叠加翻倍）；没给才翻倍并设下限
      const next = Math.min(
        MAX_ADAPTIVE_MS,
        retryAfter !== null
          ? Math.max(baseMs * 2, retryAfter)
          : Math.max(this.effective(baseMs) * 2, MIN_429_INTERVAL_MS),
      );
      if (next !== this.adaptiveMs) {
        this.adaptiveMs = next;
        this.onAdapt?.(next);
      }
      // 整队暂停到窗口恢复：后续请求的最早启动时刻推到 Retry-After 之后
      const pauseUntil = Date.now() + (retryAfter ?? next);
      if (pauseUntil > this.nextStart) this.nextStart = pauseUntil;
      this.successStreak = 0;
      return;
    }
    if (status !== null && status >= 200 && status < 300) {
      this.successStreak++;
      if (this.successStreak >= 5 && this.adaptiveMs > baseMs) {
        this.successStreak = 0;
        this.adaptiveMs = Math.max(baseMs, Math.floor(this.adaptiveMs * 0.8));
        this.onAdapt?.(this.adaptiveMs);
      }
    }
  }
}

const limiters = new Map<string, Limiter>();

function limiterKey(baseUrl: string, apiKey: string): string {
  let origin = baseUrl;
  try { origin = new URL(baseUrl).origin; } catch { /* 非法 URL 用原串 */ }
  const fp = createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
  return `${origin}|${fp}`;
}

export interface RateGateOpts {
  baseIntervalMs: number;
  signal?: AbortSignal;
  /** 持久化的自适应间隔（密钥 learnedIntervalMs），首次建限速器时播种 */
  seedMs?: number;
  /** 自适应间隔变化时回调（落盘到密钥） */
  onAdapt?: (adaptiveMs: number) => void;
}

export function rateGateFor(baseUrl: string, apiKey: string, opts: RateGateOpts): RateGate {
  const id = limiterKey(baseUrl, apiKey);
  let lim = limiters.get(id);
  if (!lim) {
    lim = new Limiter(opts.seedMs ?? 0);
    limiters.set(id, lim);
  }
  if (opts.onAdapt) lim.onAdapt = opts.onAdapt;
  const base = Math.max(0, opts.baseIntervalMs);
  return {
    beforeSend: () => lim!.waitTurn(base, opts.signal),
    onSent: () => { lim!.lastSent = Date.now(); },
    noteResult: (status, headers) => lim!.noteResult(base, status, headers),
    effectiveIntervalMs: () => lim!.effective(base),
  };
}

/** 测试用：清空全部限速器状态 */
export function _resetLimitersForTest(): void {
  limiters.clear();
}
