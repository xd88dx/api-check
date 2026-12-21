// 模型目录拉取（SPEC §7）
// 优先用探测 ok 的协议拉目录；多协议 ok 时按 openai → anthropic → gemini 取第一个。
// 失败/空目录明确报错并保留现有目录，绝不清空。
import { URL } from 'node:url';
import { request } from './httpclient.js';
import type { RateGate } from './ratelimit.js';
import { classify } from './classify.js';
import { firstOkProtocol, buildProbeUrl, type Protocol } from './probe.js';
import type { ProbeResult, ChannelModel } from './store.js';

export interface CatalogModel {
  id: string;
  contextHint?: string;
}

export interface CatalogFetchResult {
  ok: boolean;
  models: CatalogModel[]; // ok=true 时为拉到的模型；空数组需区分「空目录」语义
  error?: string; // ok=false 时的错误说明
}

/** 构造各协议的目录 URL */
export function buildCatalogUrl(baseUrl: string, proto: Protocol): string {
  // 直接复用探测 URL 归一化，再替换路径段
  const probeUrl = buildProbeUrl(baseUrl, proto);
  const u = new URL(probeUrl);
  switch (proto) {
    case 'openai':
      u.pathname = u.pathname.replace(/\/chat\/completions$/, '/models');
      break;
    case 'responses':
      u.pathname = u.pathname.replace(/\/responses$/, '/models');
      break;
    case 'anthropic':
      u.pathname = u.pathname.replace(/\/messages$/, '/models');
      break;
    case 'gemini':
      break; // 探测 URL 本身即目录 URL
  }
  return u.toString();
}

interface FetchOpts {
  baseUrl: string;
  apiKey: string;
  insecure?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  gate?: RateGate;
}

const CATALOG_MAX_MODELS = 10000;

function sanitizeModels(models: CatalogModel[]): CatalogModel[] {
  const seen = new Set<string>();
  const out: CatalogModel[] = [];
  for (const m of models) {
    if (!m || typeof m.id !== 'string' || !m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
    if (out.length >= CATALOG_MAX_MODELS) break;
  }
  return out;
}

async function fetchOpenAI(urlStr: string, opts: FetchOpts): Promise<CatalogFetchResult> {
  const url = new URL(urlStr);
  const headers: Record<string, string> = { Authorization: `Bearer ${opts.apiKey}` };
  const res = await request({ url, method: 'GET', headers, timeoutMs: opts.timeoutMs ?? 60000, insecure: opts.insecure, maxBodyBytes: 8 * 1024 * 1024, signal: opts.signal, beforeSend: opts.gate?.beforeSend, onSent: opts.gate?.onSent });
  opts.gate?.noteResult(res.status, res.headers);
  const cls = classify({ httpStatus: res.status, body: res.body, timedOut: res.timedOut, okMarkers: ['data'] });
  if (cls !== 'ok') {
    return { ok: false, models: [], error: `${cls}:${res.status ?? 'net'}` };
  }
  try {
    const data = JSON.parse(res.body) as { data?: Array<{ id: string; context_window?: number }> };
    const list = data.data ?? [];
    if (list.length === 0) return { ok: false, models: [], error: 'empty_catalog' };
    const models = sanitizeModels(
      list.map((m) => ({ id: m.id, ...(m.context_window ? { contextHint: String(m.context_window) } : {}) })),
    );
    return models.length ? { ok: true, models } : { ok: false, models: [], error: 'empty_catalog' };
  } catch {
    return { ok: false, models: [], error: 'parse_failed' };
  }
}

async function fetchAnthropic(urlStr: string, opts: FetchOpts): Promise<CatalogFetchResult> {
  const headers: Record<string, string> = {
    'x-api-key': opts.apiKey,
    'anthropic-version': '2023-06-01',
  };
  const all: CatalogModel[] = [];
  let afterId: string | undefined;
  for (let page = 0; page < 20; page++) {
    const url = new URL(urlStr);
    url.searchParams.set('limit', '1000');
    if (afterId) url.searchParams.set('after_id', afterId);
    const res = await request({ url, method: 'GET', headers, timeoutMs: opts.timeoutMs ?? 60000, insecure: opts.insecure, maxBodyBytes: 8 * 1024 * 1024, signal: opts.signal, beforeSend: opts.gate?.beforeSend, onSent: opts.gate?.onSent });
  opts.gate?.noteResult(res.status, res.headers);
    const cls = classify({ httpStatus: res.status, body: res.body, timedOut: res.timedOut, okMarkers: ['data'] });
    if (cls !== 'ok') {
      return all.length
        ? { ok: true, models: sanitizeModels(all) }
        : { ok: false, models: [], error: `${cls}:${res.status ?? 'net'}` };
    }
    try {
      const data = JSON.parse(res.body) as {
        data?: Array<{ id: string }>;
        has_more?: boolean;
        last_id?: string;
      };
      const list = data.data ?? [];
      all.push(...list.map((m) => ({ id: m.id })));
      if (!data.has_more || !data.last_id || list.length === 0) break;
      afterId = data.last_id;
    } catch {
      return { ok: false, models: [], error: 'parse_failed' };
    }
  }
  const models = sanitizeModels(all);
  return models.length ? { ok: true, models } : { ok: false, models: [], error: 'empty_catalog' };
}

async function fetchGemini(urlStr: string, opts: FetchOpts): Promise<CatalogFetchResult> {
  const all: CatalogModel[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 20; page++) {
    const url = new URL(urlStr);
    url.searchParams.set('pageSize', '1000');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    url.searchParams.set('key', opts.apiKey);
    const res = await request({ url, method: 'GET', headers: {}, timeoutMs: opts.timeoutMs ?? 60000, insecure: opts.insecure, maxBodyBytes: 8 * 1024 * 1024, signal: opts.signal, beforeSend: opts.gate?.beforeSend, onSent: opts.gate?.onSent });
  opts.gate?.noteResult(res.status, res.headers);
    const cls = classify({ httpStatus: res.status, body: res.body, timedOut: res.timedOut, okMarkers: ['models'] });
    if (cls !== 'ok') {
      return all.length
        ? { ok: true, models: sanitizeModels(all) }
        : { ok: false, models: [], error: `${cls}:${res.status ?? 'net'}` };
    }
    try {
      const data = JSON.parse(res.body) as {
        models?: Array<{ name: string; supportedGenerationMethods?: string[] }>;
        nextPageToken?: string;
      };
      const list = data.models ?? [];
      all.push(
        ...list
          .filter((m) => (m.supportedGenerationMethods ?? []).includes('generateContent'))
          .map((m) => ({ id: m.name.replace(/^models\//, '') })),
      );
      if (!data.nextPageToken || list.length === 0) break;
      pageToken = data.nextPageToken;
    } catch {
      return { ok: false, models: [], error: 'parse_failed' };
    }
  }
  const models = sanitizeModels(all);
  return models.length ? { ok: true, models } : { ok: false, models: [], error: 'empty_catalog' };
}

const FETCHERS: Record<Protocol, (url: string, opts: FetchOpts) => Promise<CatalogFetchResult>> = {
  openai: fetchOpenAI,
  responses: fetchOpenAI, // responses 与 openai 共用 /models
  anthropic: fetchAnthropic,
  gemini: fetchGemini,
};

interface CatalogOpts {
  baseUrl: string;
  apiKey: string;
  insecure?: boolean;
  timeoutMs?: number;
  probe?: Record<string, ProbeResult>;
  signal?: AbortSignal;
  gate?: RateGate;
}

/** 决定用哪个协议拉目录：优先探测 ok 的协议（openai → anthropic → gemini 顺序；responses 归入 openai 处理） */
export function pickCatalogProtocol(probe: Record<string, ProbeResult> | undefined): Protocol {
  const ok = firstOkProtocol(probe);
  if (ok) return ok;
  return 'openai'; // 无 ok 时退回 openai，由分类报错反馈
}

export async function fetchCatalog(opts: CatalogOpts): Promise<CatalogFetchResult> {
  // 首选探测 ok 的协议；失败时依次兜底其他 ok 协议（上游常只对部分协议开放 /models），
  // 全部失败才报错，错误信息保留首选协议的结果便于排查。
  const okProtos = (['openai', 'responses', 'anthropic', 'gemini'] as Protocol[]).filter(
    (p) => opts.probe?.[p]?.cls === 'ok',
  );
  const rawOrder = okProtos.length > 0 ? okProtos : [pickCatalogProtocol(opts.probe)];
  const seenUrls = new Set<string>();
  const order = rawOrder.filter((proto) => {
    const u = buildCatalogUrl(opts.baseUrl, proto);
    if (seenUrls.has(u)) return false;
    seenUrls.add(u);
    return true;
  });
  let first: CatalogFetchResult | null = null;
  for (const proto of order) {
    const result = await FETCHERS[proto](buildCatalogUrl(opts.baseUrl, proto), opts);
    if (result.ok) return result;
    first ??= result;
    // 429 是限流不是协议不支持：换协议再发只会继续撞限流，立即停
    if (result.error?.startsWith('rate_limited')) break;
  }
  return first!;
}

/** 将拉到的目录合并到现有 models：
 * - manual 模型永不删除；
 * - 已勾选的 catalog 模型即使已从上游消失也保留（只增不删已勾选项）；
 * - 未勾选且已从上游消失的 catalog 模型移除；
 * - 新目录项默认不勾选。 */
export function mergeCatalog(
  existing: ChannelModel[],
  fetched: CatalogModel[],
): ChannelModel[] {
  // 上游目录顺序不稳定,按 id 排序后再合并,保证同一目录多次拉取后展示顺序一致
  const sorted = [...fetched].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const fetchedIds = new Set(sorted.map((f) => f.id));
  const result: ChannelModel[] = [];
  const staleSelected: ChannelModel[] = [];
  for (const m of existing) {
    if (m.source === 'manual') {
      result.push(m); // manual 永不删
    } else if (m.selected && !fetchedIds.has(m.id)) {
      staleSelected.push({ ...m, stale: true }); // 已勾选但上游已无 → 保留并标记过期
    }
    // 未勾选且上游已无的 catalog 模型 → 移除（下方按新目录重排）
  }
  const existingById = new Map(existing.map((m) => [m.id, m]));
  const seen = new Set(result.map((m) => m.id));
  for (const f of sorted) {
    if (seen.has(f.id)) continue; // manual 与目录同 id 时以 manual 行为准,不重复
    seen.add(f.id);
    const old = existingById.get(f.id);
    result.push({
      id: f.id,
      selected: old ? old.selected : false,
      source: 'catalog',
      ...(f.contextHint ? { contextHint: f.contextHint } : {}),
    });
  }
  result.push(...staleSelected);
  return result;
}
