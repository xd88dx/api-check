// 最小 HTTP 客户端（node:http/https 原生实现）
// 超时双保险：socket 静默超时（timeoutMs）+ 总截止时间（deadlineMs，默认
// max(3×timeoutMs, timeoutMs+30s)），慢滴上游也无法永久占用任务位。
// 全局并发信号量封顶在飞请求，队列等待计入总截止时间。
// 支持 AbortSignal（任务停止/关机）、有限重定向（跨域剥离凭据头）。
import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';

export interface RawResponse {
  status: number | null;
  body: string; // 截断至 maxBodyBytes
  timedOut: boolean;
  aborted?: boolean;
  /** 仅透出限速相关响应头（retry-after），供 429 暂停续跑 */
  headers?: Record<string, string>;
}

export interface RequestOptions {
  url: URL;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number; // 静默超时
  deadlineMs?: number; // 总截止时间（含排队与重定向）
  insecure?: boolean;
  maxBodyBytes?: number;
  signal?: AbortSignal;
  /** 请求数据实际刷到 socket 时回调（冷连接握手后才触发），供节流校正 */
  onSent?: () => void;
  /** 拿到全局并发槽位、真正发送前执行（节流在此等待，排队不破坏启动间隔） */
  beforeSend?: () => Promise<void>;
}

// 连接复用：Agent 按协议+证书校验模式缓存，矩阵/探测的连续请求复用同一条
// TCP+TLS 连接，不再每请求重新握手。
const agents = new Map<string, http.Agent | https.Agent>();

function agentFor(url: URL, insecure: boolean): http.Agent | https.Agent {
  const cacheKey = `${url.protocol}:${insecure ? 'insecure' : 'secure'}`;
  let agent = agents.get(cacheKey);
  if (!agent) {
    const opts = { keepAlive: true, keepAliveMsecs: 1000, maxSockets: 64, maxFreeSockets: 16 };
    agent =
      url.protocol === 'https:'
        ? new https.Agent({ ...opts, rejectUnauthorized: !insecure })
        : new http.Agent(opts);
    agents.set(cacheKey, agent);
  }
  return agent;
}

// 全局在飞上限：多渠道/多 key 矩阵的 worker 数可达上千，请求层统一封顶，
// 避免 Agent 队列无界排队与上游连接风暴。
const MAX_IN_FLIGHT = 64;
let inFlight = 0;
const waitQueue: Array<() => void> = [];

function acquireSlot(deadlineAt: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (inFlight < MAX_IN_FLIGHT) {
    inFlight++;
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const entry = () => {
      cleanup();
      inFlight++;
      resolve(true);
    };
    const timer = setTimeout(
      () => {
        cleanup();
        resolve(false);
      },
      Math.max(0, deadlineAt - Date.now()),
    );
    const onAbort = () => {
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const i = waitQueue.indexOf(entry);
      if (i >= 0) waitQueue.splice(i, 1);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    waitQueue.push(entry);
  });
}

function releaseSlot(): void {
  inFlight--;
  const next = waitQueue.shift();
  if (next) next();
}

const MAX_REDIRECTS = 5;
const CREDENTIAL_HEADERS = ['authorization', 'x-api-key', 'cookie'];

function singleRequest(
  opts: RequestOptions,
  url: URL,
  headers: Record<string, string>,
  body: string | undefined,
  deadlineAt: number,
): Promise<RawResponse & { location?: string }> {
  const { method, timeoutMs, insecure = false } = opts;
  const maxBodyBytes = opts.maxBodyBytes ?? 1024 * 1024;
  const mod = url.protocol === 'https:' ? https : http;

  return new Promise((resolve) => {
    let settled = false;
    let silenceTimedOut = false;
    let deadlineHit = false;
    const finish = (r: RawResponse & { location?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };
    const finalHeaders =
      body !== undefined &&
      !Object.keys(headers).some((h) => h.toLowerCase() === 'content-length')
        ? { ...headers, 'Content-Length': String(Buffer.byteLength(body)) }
        : headers;

    let req: http.ClientRequest;
    try {
      req = mod.request(
        url,
        {
          method,
          headers: finalHeaders,
          agent: agentFor(url, insecure),
          timeout: Math.max(1, timeoutMs),
        },
        (res) => {
          const retryAfter = res.headers['retry-after'];
          const respHeaders = retryAfter ? { 'retry-after': String(retryAfter) } : undefined;
          const chunks: Buffer[] = [];
          let received = 0;
          res.on('data', (chunk: Buffer) => {
            if (received >= maxBodyBytes) return;
            const room = maxBodyBytes - received;
            chunks.push(chunk.length <= room ? chunk : chunk.subarray(0, room));
            received += Math.min(chunk.length, room);
            if (received >= maxBodyBytes) {
              // 读够即断：已拿到足够判定/解析的内容，不等挂死的连接
              finish({
                status: res.statusCode ?? null,
                body: Buffer.concat(chunks).toString('utf8'),
                timedOut: false,
                location: res.headers.location,
                headers: respHeaders,
              });
              req.destroy();
            }
          });
          res.on('end', () => {
            finish({
              status: res.statusCode ?? null,
              body: Buffer.concat(chunks).toString('utf8'),
              timedOut: false,
              location: res.headers.location,
              headers: respHeaders,
            });
          });
          res.on('error', () => {
            finish({
              status: res.statusCode ?? null,
              body: Buffer.concat(chunks).toString('utf8'),
              timedOut: silenceTimedOut || deadlineHit,
              aborted: opts.signal?.aborted === true,
            });
          });
        },
      );
    } catch {
      // 非法 header/URL 等同步抛错：统一收敛为网络错误，调用方无需防抛
      finish({ status: null, body: '', timedOut: false });
      return;
    }

    const deadlineTimer = setTimeout(
      () => {
        deadlineHit = true;
        req.destroy();
        finish({ status: null, body: '', timedOut: true });
      },
      Math.max(0, deadlineAt - Date.now()),
    );
    const onAbort = () => {
      req.destroy();
      finish({ status: null, body: '', timedOut: false, aborted: true });
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    if (opts.onSent) {
      // 发送时刻 = 连接建立与请求数据刷出两者较晚者，服务端侧间隔才不缩水
      const onSent = opts.onSent;
      let connected = false;
      let flushed = false;
      let notified = false;
      const maybeNotify = () => {
        if (connected && flushed && !notified) {
          notified = true;
          onSent();
        }
      };
      req.on('finish', () => {
        flushed = true;
        maybeNotify();
      });
      req.on('socket', (socket) => {
        if ((socket as { connecting?: boolean }).connecting) {
          socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
            connected = true;
            maybeNotify();
          });
        } else {
          connected = true;
          maybeNotify();
        }
      });
    }
    req.on('timeout', () => {
      silenceTimedOut = true;
      req.destroy();
      finish({ status: null, body: '', timedOut: true });
    });
    req.on('error', () => {
      finish({
        status: null,
        body: '',
        timedOut: silenceTimedOut || deadlineHit,
        aborted: opts.signal?.aborted === true,
      });
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export async function request(opts: RequestOptions): Promise<RawResponse> {
  const timeoutMs = Math.max(1, opts.timeoutMs);
  const deadlineMs = opts.deadlineMs ?? Math.max(timeoutMs * 3, timeoutMs + 30000);
  const deadlineAt = Date.now() + deadlineMs;
  if (!(await acquireSlot(deadlineAt, opts.signal))) {
    return { status: null, body: '', timedOut: !opts.signal?.aborted, aborted: opts.signal?.aborted };
  }
  try {
    if (opts.beforeSend) await opts.beforeSend();
    if (opts.signal?.aborted) return { status: null, body: '', timedOut: false, aborted: true };
    if (Date.now() >= deadlineAt) return { status: null, body: '', timedOut: true };
    let url = opts.url;
    let headers = { ...opts.headers };
    let body = opts.body;
    let method = opts.method;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (Date.now() >= deadlineAt) return { status: null, body: '', timedOut: true };
      const res = await singleRequest({ ...opts, method }, url, headers, body, deadlineAt);
      const status = res.status;
      if (
        status === null ||
        ![301, 302, 303, 307, 308].includes(status) ||
        !res.location ||
        hop === MAX_REDIRECTS
      ) {
        const { location: _loc, ...rest } = res;
        return rest;
      }
      let next: URL;
      try {
        next = new URL(res.location, url);
      } catch {
        const { location: _loc, ...rest } = res;
        return rest;
      }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        const { location: _loc, ...rest } = res;
        return rest;
      }
      if (next.origin !== url.origin) {
        // 跨域重定向剥离凭据头与 URL 内 key，避免把密钥送到第三方
        headers = Object.fromEntries(
          Object.entries(headers).filter(([h]) => !CREDENTIAL_HEADERS.includes(h.toLowerCase())),
        );
        next.searchParams.delete('key');
      }
      if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        headers = Object.fromEntries(
          Object.entries(headers).filter(
            ([h]) => !['content-length', 'content-type'].includes(h.toLowerCase()),
          ),
        );
      }
      url = next;
    }
    return { status: null, body: '', timedOut: false };
  } finally {
    releaseSlot();
  }
}
