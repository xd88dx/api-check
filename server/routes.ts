import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { json as expressJson, Router, type Request, type Response, type NextFunction } from 'express';
import { z, ZodError } from 'zod';
import { clampTestDefaults, type Store, type Channel, type ChannelKey, type ChannelState } from './store.js';
import { mask } from './mask.js';
import { acquireTask, anyTaskRunning, getTask, isTaskRunning, runProbe, runCatalog, stopTask } from './tasks.js';
import { runTest } from './runner.js';
import { pickMainProtocol } from './probe.js';
import { pushCore, pullCore, syncCore, scheduleMutationSync, normalizeChannels } from './gistsync.js';

// ---------- zod schemas ----------

const baseUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .transform((s, ctx) => {
    try {
      const u = new URL(s);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
      // 剥离 userinfo/query/fragment：避免凭据进入展示 URL、拼接路径错位
      u.username = '';
      u.password = '';
      u.search = '';
      u.hash = '';
      return u.toString().replace(/\/$/, '');
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'baseUrl must be a valid http(s) URL' });
      return z.NEVER;
    }
  });

const channelCreateSchema = z.object({
  name: z.string().trim().min(1).max(100),
  baseUrl: baseUrlSchema,
  insecure: z.boolean().optional().default(false),
});

const channelUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    baseUrl: baseUrlSchema.optional(),
    insecure: z.boolean().optional(),
    enabled: z.boolean().optional(),
    deprecated: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'empty body');

const keyEntrySchema = z.object({
  id: z.string().min(1).optional(),
  label: z.string().trim().min(1).max(100),
  key: z.string().max(500).optional(), // 编辑留空 = 不改
  enabled: z.boolean(),
  concurrency: z.number().int().min(1).max(16).optional().default(1),
});

const keysReplaceSchema = z.object({
  keys: z.array(keyEntrySchema).max(100),
});

const modelsUpdateSchema = z
  .object({
    selected: z.array(z.string().min(1).max(300)).max(10000).optional(),
    addManual: z.array(z.string().trim().min(1).max(300)).max(100).optional(),
    removeManual: z.array(z.string().min(1).max(300)).max(1000).optional(),
    removeModels: z.array(z.string().min(1).max(300)).max(1000).optional(),
  })
  .refine(
    (v) =>
      v.selected !== undefined ||
      v.addManual !== undefined ||
      v.removeManual !== undefined ||
      v.removeModels !== undefined,
    'empty body',
  );

const channelOrderSchema = z.object({
  ids: z.array(z.string().min(1)).max(1000),
});

const backupChannelSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1).max(100),
  baseUrl: baseUrlSchema,
  insecure: z.boolean().optional(),
  enabled: z.boolean().optional(),
  createdAt: z.string().optional(),
  keys: z
    .array(
      z.object({
        id: z.string().optional(),
        label: z.string().trim().min(1).max(100),
        key: z.string().min(1).max(500),
        enabled: z.boolean().optional(),
        concurrency: z.number().int().min(1).max(16).optional(),
        createdAt: z.string().optional(),
      }),
    )
    .max(100)
    .optional()
    .default([]),
  models: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(300),
        selected: z.boolean().optional(),
        source: z.enum(['catalog', 'manual']).optional(),
        contextHint: z.string().max(100).optional(),
        stale: z.boolean().optional(),
      }),
    )
    .max(10000)
    .optional()
    .default([]),
});

const backupSchema = z.object({
  config: z.object({
    channels: z.array(z.unknown()).max(1000),
    testDefaults: z
      .object({
        intervalMs: z.number().optional(),
        timeoutMs: z.number().optional(),
        repeat: z.number().optional(),
      })
      .optional(),
  }),
});

const testStartSchema = z.object({
  modelIds: z.array(z.string().min(1).max(300)).max(10000).optional(),
  keyIds: z.array(z.string().min(1).max(200)).max(100).optional(),
  intervalMs: z.number().int().min(0).max(600000).optional(),
  timeoutMs: z.number().int().min(1000).max(600000).optional(),
  repeat: z.number().int().min(1).max(10).optional(),
  skipFreshMinutes: z.number().int().min(0).max(10080).optional(),
  keyScope: z.enum(['first', 'all']).optional(),
});

const probeStartSchema = z.object({
  model: z.string().min(1).max(200).optional(),
});

const gistConfigSchema = z
  .object({
    token: z.string().trim().max(500).optional(),
    gistId: z.string().trim().regex(/^[A-Za-z0-9_-]{0,200}$/).optional(),
  })
  .refine((v) => v.token !== undefined || v.gistId !== undefined, 'empty body');

// ---------- 认证：HttpOnly 会话 Cookie（前端不持有密码）+ x-auth 头（API 客户端） ----------

const SESSION_COOKIE = 'api-check-session';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

function sha256(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

/** 常数时间比对（先哈希，长度不泄露） */
function secretEquals(given: string, expected: string): boolean {
  return timingSafeEqual(sha256(given), sha256(expected));
}

function sessionToken(password: string, expiresAt: number): string {
  const sig = createHmac('sha256', password).update(String(expiresAt)).digest('base64url');
  return `${expiresAt}.${sig}`;
}

function validSession(password: string, cookieHeader: string | undefined): boolean {
  if (!cookieHeader) return false;
  const match = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`).exec(cookieHeader);
  if (!match) return false;
  const [expStr, sig] = decodeURIComponent(match[1]).split('.');
  const expiresAt = Number(expStr);
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now() || !sig) return false;
  return secretEquals(sig, createHmac('sha256', password).update(String(expiresAt)).digest('base64url'));
}

/** PANEL_PASSWORD 非空时拦截 /api/*（login/logout 放行） */
export function authGuard(password: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!password) {
      next();
      return;
    }
    if (req.path === '/login' || req.path === '/logout') {
      next();
      return;
    }
    if (secretEquals(String(req.headers['x-auth'] ?? ''), password)) {
      next();
      return;
    }
    if (validSession(password, req.headers.cookie)) {
      // Cookie 鉴权的写请求要求自定义头，防 CSRF（SameSite=Strict 之外再加一层）
      if (req.method !== 'GET' && req.headers['x-api-check'] !== '1') {
        res.status(403).json({ error: 'csrf_check_failed' });
        return;
      }
      next();
      return;
    }
    res.status(401).json({ error: 'unauthorized' });
  };
}

// 登录限速：同 IP 5 分钟内最多 10 次失败
const loginFailures = new Map<string, number[]>();
function loginRateLimited(ip: string): boolean {
  const now = Date.now();
  const list = (loginFailures.get(ip) ?? []).filter((t) => now - t < 5 * 60000);
  loginFailures.set(ip, list);
  return list.length >= 10;
}
function recordLoginFailure(ip: string): void {
  const list = loginFailures.get(ip) ?? [];
  list.push(Date.now());
  loginFailures.set(ip, list);
}

// ---------- helpers ----------

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function toPublicChannel(ch: Channel) {
  return {
    id: ch.id,
    name: ch.name,
    baseUrl: ch.baseUrl,
    insecure: ch.insecure,
    enabled: ch.enabled,
    deprecated: ch.deprecated === true,
    createdAt: ch.createdAt,
    keys: ch.keys.map((k) => ({
      id: k.id,
      label: k.label,
      key: mask(k.key),
      enabled: k.enabled,
      concurrency: k.concurrency,
      createdAt: k.createdAt,
    })),
    models: ch.models,
  };
}

/**
 * 列表摘要：只带列表页需要的计数与状态概览，不带 models/results/rawSnippet。
 * 渠道多、模型多、矩阵结果大时，列表 payload 从几百 KB 降到几 KB；
 * 编辑页需要的全量数据走 GET /channels/:id。
 */
function toChannelSummary(store: Store, ch: Channel) {
  const st = store.getState().channels[ch.id];
  const probeValues = st?.probe ? Object.values(st.probe) : [];
  // 结果计数只算当前已勾选模型 × 已启用密钥，历史格（已删/已取消）不污染可用率
  const selectedIds = new Set(ch.models.filter((m) => m.selected).map((m) => m.id));
  const enabledKeyIds = new Set(ch.keys.filter((k) => k.enabled).map((k) => k.id));
  const cells = st?.results
    ? Object.entries(st.results)
        .filter(([modelId]) => selectedIds.has(modelId))
        .flatMap(([, row]) =>
          Object.entries(row)
            .filter(([keyId]) => enabledKeyIds.has(keyId))
            .map(([, cell]) => cell),
        )
    : [];
  return {
    id: ch.id,
    name: ch.name,
    baseUrl: ch.baseUrl,
    insecure: ch.insecure,
    enabled: ch.enabled,
    deprecated: ch.deprecated === true,
    createdAt: ch.createdAt,
    keyCount: ch.keys.length,
    enabledKeyCount: ch.keys.filter((k) => k.enabled).length,
    modelCount: ch.models.length,
    selectedModelCount: ch.models.filter((m) => m.selected).length,
    probeOk: probeValues.filter((p) => p.cls === 'ok').length,
    probeTotal: probeValues.length,
    resultOk: cells.filter((c) => c.cls === 'ok').length,
    resultTotal: cells.length,
    catalogAt: st?.catalogAt ?? null,
    lastTestAt: st?.lastTestAt ?? null,
  };
}

function findChannel(store: Store, id: string): Channel {
  const ch = store.getConfig().channels.find((c) => c.id === id);
  if (!ch) throw new HttpError(404, 'channel not found');
  return ch;
}

/** 导出负载：渠道信息 + 勾选模型清单 + 最近矩阵结果摘要；不含任何 key 字段（连掩码/id 也不出） */
export function buildExportPayload(ch: Channel, st?: ChannelState) {
  const selectedIds = new Set(ch.models.filter((m) => m.selected).map((m) => m.id));
  const enabledKeys = ch.keys.filter((k) => k.enabled);
  const labelCounts = new Map<string, number>();
  const labelById = new Map(
    enabledKeys.map((k) => {
      const n = (labelCounts.get(k.label) ?? 0) + 1;
      labelCounts.set(k.label, n);
      return [k.id, n === 1 ? k.label : `${k.label} (${n})`] as const;
    }),
  );
  const results = st?.results
    ? Object.fromEntries(
        Object.entries(st.results)
          .filter(([modelId]) => selectedIds.has(modelId))
          .map(([modelId, row]) => [
            modelId,
            Object.fromEntries(
              Object.entries(row)
                .filter(([keyId]) => labelById.has(keyId))
                .map(([keyId, cell]) => [
                  labelById.get(keyId)!,
                  { cls: cell.cls, latencyMs: cell.latencyMs, httpStatus: cell.httpStatus, at: cell.at },
                ]),
            ),
          ]),
      )
    : null;
  return {
    exportedAt: new Date().toISOString(),
    channel: {
      name: ch.name,
      baseUrl: ch.baseUrl,
      insecure: ch.insecure,
      enabled: ch.enabled,
      createdAt: ch.createdAt,
      keyCount: ch.keys.length,
    },
    selectedModels: ch.models
      .filter((m) => m.selected)
      .map((m) => ({
        id: m.id,
        source: m.source,
        ...(m.contextHint ? { contextHint: m.contextHint } : {}),
      })),
    lastTestAt: st?.lastTestAt ?? null,
    results,
  };
}

/** 渠道状态（probe/catalog/矩阵结果与任务快照），供前端展示 */
function channelStatePublic(store: Store, id: string) {
  const st = store.getState().channels[id];
  if (!st) return {};
  return {
    probe: st.probe,
    catalogAt: st.catalogAt,
    lastTestAt: st.lastTestAt,
    results: st.results,
  };
}

/** 掩码形态判定：含 U+2026 省略号，或与既有 key 的 mask() 输出一致（防掩码回填覆盖真 key） */
function isMaskShaped(key: string, existingKey?: string): boolean {
  return key.includes('…') || (existingKey !== undefined && key === mask(existingKey));
}

/** 整表替换密钥：有 id 且已存在→更新（key 留空/掩码形态 = 不改）；无 id→新增；缺席→删除 */
function replaceKeys(ch: Channel, entries: z.infer<typeof keyEntrySchema>[]): ChannelKey[] {
  const now = new Date().toISOString();
  const result: ChannelKey[] = [];
  const seen = new Set<string>();
  const seenLabels = new Set<string>();
  for (const e of entries) {
    const labelKey = e.label.toLowerCase();
    if (seenLabels.has(labelKey)) {
      throw new HttpError(400, `duplicate key label "${e.label}"`);
    }
    seenLabels.add(labelKey);
    if (e.id) {
      const existing = ch.keys.find((k) => k.id === e.id);
      if (existing) {
        if (seen.has(existing.id)) {
          throw new HttpError(400, `duplicate key id "${e.id}"`);
        }
        seen.add(existing.id);
        // 提交掩码形态 key（含前端掩码回填污染）→ 视为未修改，保留原 key
        const keepKey = !e.key || isMaskShaped(e.key, existing.key);
        result.push({
          ...existing,
          label: e.label,
          enabled: e.enabled,
          concurrency: e.concurrency,
          ...(!keepKey ? { key: e.key! } : {}),
        });
        continue;
      }
    }
    if (!e.key) {
      throw new HttpError(400, `key is required for new entry "${e.label}"`);
    }
    // 新行提交掩码形态 key 必是误输入（掩码只应出现在展示侧）→ 拒绝
    if (isMaskShaped(e.key)) {
      throw new HttpError(
        400,
        `key for new entry "${e.label}" looks like a masked value; paste the plaintext key`,
      );
    }
    const created: ChannelKey = {
      id: randomUUID(),
      label: e.label,
      key: e.key,
      enabled: e.enabled,
      concurrency: e.concurrency,
      createdAt: now,
    };
    seen.add(created.id);
    result.push(created);
  }
  return result;
}

// ---------- router ----------

export function createRouter(store: Store, password = ''): Router {
  const r = Router();
  r.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });
  r.use(expressJson({ limit: '5mb' }));
  r.use(authGuard(password));

  // 登录：校验密码 → 下发 HttpOnly 会话 Cookie，前端不保存密码
  r.post('/login', (req, res) => {
    const ip = req.ip ?? 'unknown';
    if (password && loginRateLimited(ip)) {
      res.status(429).json({ error: 'too_many_attempts' });
      return;
    }
    const body = (req.body ?? {}) as { password?: string };
    if (!password || secretEquals(String(body.password ?? ''), password)) {
      loginFailures.delete(ip);
      if (password) {
        const expiresAt = Date.now() + SESSION_TTL_MS;
        res.setHeader(
          'Set-Cookie',
          `${SESSION_COOKIE}=${encodeURIComponent(sessionToken(password, expiresAt))}; ` +
            `HttpOnly; SameSite=Strict; Path=/api; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
        );
      }
      res.json({ ok: true });
      return;
    }
    recordLoginFailure(ip);
    res.status(401).json({ error: 'unauthorized' });
  });

  r.post('/logout', (_req, res) => {
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0`,
    );
    res.json({ ok: true });
  });

  // 渠道列表摘要（计数/状态概览；全量数据走详情接口；附测试默认值与鉴权状态）
  r.get('/channels', (_req, res) => {
    // 允许浏览器缓存但每次必须 revalidate：数据未变时 Express ETag 回 304
    res.setHeader('Cache-Control', 'private, no-cache');
    res.json({
      channels: store.getConfig().channels.map((ch) => toChannelSummary(store, ch)),
      testDefaults: store.getConfig().testDefaults,
      authRequired: Boolean(password),
    });
  });

  // 渠道详情（编辑页全量：key 掩码 + models + 探测/目录/矩阵状态）
  r.get('/channels/:id', (req, res) => {
    const ch = findChannel(store, req.params.id);
    res.setHeader('Cache-Control', 'private, no-cache');
    res.json({
      channel: { ...toPublicChannel(ch), state: channelStatePublic(store, ch.id) },
    });
  });

  // 新建渠道
  r.post('/channels', async (req, res) => {
    const body = channelCreateSchema.parse(req.body);
    const now = new Date().toISOString();
    const ch: Channel = {
      id: randomUUID(),
      name: body.name,
      baseUrl: body.baseUrl,
      insecure: body.insecure,
      enabled: true,
      createdAt: now,
      keys: [],
      models: [],
    };
    if (store.getConfig().channels.length >= 1000) {
      throw new HttpError(400, 'channel_limit_reached');
    }
    store.getConfig().channels.push(ch);
    await store.saveConfig();
    scheduleMutationSync(store);
    res.status(201).json({ channel: toPublicChannel(ch) });
  });

  // 拖动排序:按 ids 重排;未列出或重复的渠道按原顺序补到末尾
  r.put('/channels/order', async (req, res) => {
    const { ids } = channelOrderSchema.parse(req.body);
    const cfg = store.getConfig();
    const byId = new Map(cfg.channels.map((c) => [c.id, c]));
    const next: Channel[] = [];
    for (const id of ids) {
      const ch = byId.get(id);
      if (!ch) continue;
      next.push(ch);
      byId.delete(id);
    }
    for (const ch of cfg.channels) {
      if (byId.has(ch.id)) next.push(ch);
    }
    cfg.channels = next;
    await store.saveConfig();
    scheduleMutationSync(store);
    res.json({ ok: true, ids: next.map((c) => c.id) });
  });

  // 更新渠道
  r.put('/channels/:id', async (req, res) => {
    const ch = findChannel(store, req.params.id);
    const body = channelUpdateSchema.parse(req.body);
    if (body.name !== undefined) ch.name = body.name;
    if (body.baseUrl !== undefined) ch.baseUrl = body.baseUrl;
    if (body.insecure !== undefined) ch.insecure = body.insecure;
    if (body.enabled !== undefined) {
      ch.enabled = body.enabled;
      if (body.enabled) ch.deprecated = false;
    }
    if (body.deprecated !== undefined) {
      ch.deprecated = body.deprecated;
      // 废弃即停用、恢复废弃即启用，状态只有一个口径
      ch.enabled = !body.deprecated;
    }
    await store.saveConfig();
    scheduleMutationSync(store);
    res.json({ channel: toPublicChannel(ch) });
  });

  // 删除渠道
  r.delete('/channels/:id', async (req, res) => {
    const ch = findChannel(store, req.params.id);
    if (isTaskRunning(ch.id)) throw new HttpError(409, 'task_already_running');
    const cfg = store.getConfig();
    cfg.channels = cfg.channels.filter((c) => c.id !== ch.id);
    delete store.getState().channels[ch.id];
    await store.saveConfig();
    await store.saveState();
    scheduleMutationSync(store);
    res.json({ ok: true });
  });

  // 整表替换密钥
  r.put('/channels/:id/keys', async (req, res) => {
    const ch = findChannel(store, req.params.id);
    const body = keysReplaceSchema.parse(req.body);
    ch.keys = replaceKeys(ch, body.keys);
    await store.saveConfig();
    scheduleMutationSync(store);
    res.json({ channel: toPublicChannel(ch) });
  });

  // 单 key 明文出口（另一明文出口是备份导出；两者均 no-store 且受面板鉴权保护）
  r.get('/channels/:id/keys/:keyId/plaintext', (req, res) => {
    const ch = findChannel(store, req.params.id);
    const k = ch.keys.find((x) => x.id === req.params.keyId);
    if (!k) throw new HttpError(404, 'key not found');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ key: k.key });
  });

  // 勾选集与手动添加模型
  r.put('/channels/:id/models', async (req, res) => {
    const ch = findChannel(store, req.params.id);
    const body = modelsUpdateSchema.parse(req.body);
    if (body.addManual) {
      const existing = new Set(ch.models.map((m) => m.id));
      for (const id of body.addManual) {
        if (!existing.has(id)) {
          existing.add(id);
          ch.models.push({ id, selected: true, source: 'manual' });
        }
      }
    }
    if (body.removeManual) {
      const rm = new Set(body.removeManual);
      ch.models = ch.models.filter((m) => !(m.source === 'manual' && rm.has(m.id)));
    }
    if (body.removeModels) {
      const rm = new Set(body.removeModels);
      ch.models = ch.models.filter((m) => !rm.has(m.id));
    }
    if (body.selected) {
      const set = new Set(body.selected);
      for (const m of ch.models) {
        m.selected = set.has(m.id);
      }
    }
    await store.saveConfig();
    scheduleMutationSync(store);
    res.json({ channel: toPublicChannel(ch) });
  });

  // ---- M2：探测 / 目录 / 任务轮询 ----

  // 四协议探测（后台任务；body.model 可选：指定时四协议全部用该模型，不走目录候选循环）
  r.post('/channels/:id/probe', (req, res) => {
    const ch = findChannel(store, req.params.id);
    if (!ch.enabled) throw new HttpError(409, 'channel_disabled');
    const body = probeStartSchema.parse(req.body ?? {});
    const task = acquireTask(ch.id, 'probe', 4);
    if (!task) throw new HttpError(409, 'task_already_running');
    void runProbe(store, ch.id, body.model ? { model: body.model } : undefined);
    res.status(202).json({ task });
  });

  // 拉取模型目录（后台任务）
  r.post('/channels/:id/catalog', (req, res) => {
    const ch = findChannel(store, req.params.id);
    if (!ch.enabled) throw new HttpError(409, 'channel_disabled');
    const task = acquireTask(ch.id, 'catalog', 1);
    if (!task) throw new HttpError(409, 'task_already_running');
    void runCatalog(store, ch.id);
    res.status(202).json({ task });
  });

  // 任务进度轮询（无内存任务时回退到 state 快照，重启恢复场景）。
  // 矩阵任务附带该渠道当前 results，前端逐格增量上屏，不必等整轮结束再全量刷新。
  r.get('/channels/:id/task', (req, res) => {
    const ch = findChannel(store, req.params.id);
    res.setHeader('Cache-Control', 'no-store');
    const mem = getTask(ch.id);
    if (mem) {
      const st = store.getState().channels[ch.id];
      // 前端带上已见的 completed：没新格完成就不重复传整份 results
      const seenCompleted = Number(req.query.completed);
      const includeResults =
        mem.type === 'test' &&
        !(Number.isInteger(seenCompleted) && seenCompleted === (mem.completed ?? -1) && mem.running);
      res.json({
        task: mem,
        ...(includeResults
          ? { results: st?.results ?? {}, lastTestAt: st?.lastTestAt ?? null }
          : {}),
      });
      return;
    }
    const snap = store.getState().channels[ch.id]?.task;
    if (snap) {
      res.json({
        task: {
          type: snap.type,
          running: snap.running,
          stopped: snap.stopped,
          currentIndex: snap.current?.index ?? snap.total,
          total: snap.total,
          ...(snap.current ? { current: snap.current } : {}),
          startedAt: '',
        },
      });
      return;
    }
    res.json({ task: null });
  });

  // ---- M3：矩阵测试 ----

  // 启动矩阵（后台任务；body.repeat / body.intervalMs 显式给出时持久化至 testDefaults）
  r.post('/channels/:id/test', async (req, res) => {
    const ch = findChannel(store, req.params.id);
    if (!ch.enabled) throw new HttpError(409, 'channel_disabled');
    const body = testStartSchema.parse(req.body ?? {});
    // 主协议 = 探测 ok 的第一个；无 ok 但目录非空时兜底 openai
    if (!pickMainProtocol(store.getState().channels[ch.id]?.probe, ch.models.length > 0)) {
      throw new HttpError(409, 'probe_first');
    }
    // 显式给出的 repeat/intervalMs 持久化至 testDefaults（落盘后再占用任务位）
    if (body.repeat !== undefined || body.intervalMs !== undefined) {
      const td = store.getConfig().testDefaults;
      if (body.repeat !== undefined) td.repeat = body.repeat;
      if (body.intervalMs !== undefined) td.intervalMs = body.intervalMs;
      await store.saveConfig();
      scheduleMutationSync(store);
    }
    const task = acquireTask(ch.id, 'test', 0);
    if (!task) throw new HttpError(409, 'task_already_running');
    void runTest(store, ch.id, body);
    res.status(202).json({ task });
  });

  // 停止指定渠道的运行中任务（探测/目录/矩阵）：abort 在飞请求、队列清空
  r.post('/channels/:id/task/stop', (req, res) => {
    const ch = findChannel(store, req.params.id);
    res.json({ ok: true, stopped: stopTask(ch.id) });
  });

  // ---- M8：Gist 同步（配置态全量，上传前加密；三方对比决策在 gistsync.ts） ----

  // 配置状态：token 只回掩码，gist_id / 最近同步结果回原文
  r.get('/gist', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const g = store.getConfig().gist!;
    res.json({
      configured: Boolean(g.token && g.gistId),
      tokenMasked: g.token ? mask(g.token) : '',
      gistId: g.gistId,
      syncedAt: g.syncedAt,
      lastResult: g.lastResult,
    });
  });

  // 保存 token/gist_id；token 留空或掩码形态 = 不改（与 key 编辑同防线）；gist_id 变更时基线作废
  r.put('/gist', async (req, res) => {
    const body = gistConfigSchema.parse(req.body);
    const g = store.getConfig().gist!;
    const nextToken = (body.token ?? '').trim();
    if (nextToken && nextToken !== g.token && !isMaskShaped(nextToken, g.token)) {
      g.token = nextToken;
    }
    const nextGistId = (body.gistId ?? g.gistId).trim();
    if (nextGistId !== g.gistId) {
      g.gistId = nextGistId;
      g.baselineHash = '';
    }
    await store.saveConfig();
    res.json({ ok: true });
  });

  // 推送（无 gist_id 时自动创建私密 Gist）
  r.post('/gist/push', async (_req, res) => {
    try {
      const out = await pushCore(store, '手动推送');
      res.json({ ok: true, action: out.action, gistId: out.gistId ?? '', htmlUrl: out.htmlUrl ?? '' });
    } catch (e) {
      res.status(502).json({ error: String((e as Error)?.message ?? e) });
    }
  });

  // 拉取：Gist 配置态覆盖本地（state 保留）
  r.post('/gist/pull', async (_req, res) => {
    if (anyTaskRunning()) throw new HttpError(409, 'task_already_running');
    try {
      const out = await pullCore(store, '手动拉取');
      res.json({ ok: true, action: out.action, channels: out.channels ?? 0 });
    } catch (e) {
      res.status(502).json({ error: String((e as Error)?.message ?? e) });
    }
  });

  // 三方对比同步：本地/Gist/基线 → 自动推送/拉取/冲突跳过
  r.post('/gist/sync', async (_req, res) => {
    if (anyTaskRunning()) throw new HttpError(409, 'task_already_running');
    try {
      const out = await syncCore(store, '手动同步');
      res.json({ ok: true, action: out.action, ...(out.detail ? { detail: out.detail } : {}) });
    } catch (e) {
      res.status(502).json({ error: String((e as Error)?.message ?? e) });
    }
  });

  // ---- M4：导出（渠道信息 + 勾选模型清单 + 最近矩阵结果摘要；不含任何 key 字段） ----
  // ---- 备份:导出配置态全量(含 key 明文，本地明文备份；Gist 侧为密文);导入覆盖本地配置 ----
  r.get('/backup/export', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const cfg = store.getConfig();
    res.json({
      app: 'api-check',
      version: 1,
      exported_at: Date.now(),
      config: { channels: cfg.channels, testDefaults: cfg.testDefaults },
    });
  });

  r.post('/backup/import', async (req, res) => {
    if (anyTaskRunning()) throw new HttpError(409, 'task_already_running');
    const body = backupSchema.parse(req.body);
    const valid: unknown[] = [];
    let skipped = 0;
    for (const raw of body.config.channels) {
      const parsed = backupChannelSchema.safeParse(raw);
      if (!parsed.success) {
        skipped += 1;
        continue;
      }
      valid.push(parsed.data);
    }
    const imported = normalizeChannels(valid) as unknown as Channel[];
    if (imported.length === 0) throw new HttpError(400, '备份中没有可用渠道');
    const cfg = store.getConfig();
    cfg.channels = imported;
    if (body.config.testDefaults) {
      cfg.testDefaults = clampTestDefaults({
        ...cfg.testDefaults,
        ...body.config.testDefaults,
      });
    }
    // 状态只保留导入后仍存在的渠道；Gist 基线作废，待人工推送/拉取裁决，
    // 避免自动同步按旧基线把导入结果推走或拉回覆盖
    const importedIds = new Set(imported.map((c) => c.id));
    const state = store.getState();
    for (const id of Object.keys(state.channels)) {
      if (!importedIds.has(id)) delete state.channels[id];
    }
    if (cfg.gist?.token && cfg.gist?.gistId) {
      cfg.gist = { ...cfg.gist, baselineHash: '', lastResult: '本地已导入备份，待手动推送或拉取' };
    }
    await store.saveConfig();
    await store.saveState();
    res.json({ ok: true, imported: imported.length, skipped });
  });

  r.get('/channels/:id/export', (req, res) => {
    const ch = findChannel(store, req.params.id);
    const payload = buildExportPayload(ch, store.getState().channels[ch.id]);
    res.setHeader('Cache-Control', 'no-store');
    const encoded = encodeURIComponent(`api-check-export-${new Date().toISOString().slice(0, 10)}.json`);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="api-check-export.json"; filename*=UTF-8''${encoded}`,
    );
    res.send(JSON.stringify(payload, null, 2));
  });

  r.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  return r;
}

// ---------- 错误处理中间件 ----------

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    next(err);
    return;
  }
  const e = err as { type?: string; status?: number };
  if (e?.type === 'entity.too.large') {
    res.status(413).json({ error: 'payload_too_large' });
    return;
  }
  if (err instanceof SyntaxError || e?.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'invalid_json' });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'validation_failed',
      issues: err.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      })),
    });
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  console.error('[api] unhandled error at', _req.path, (err as Error)?.stack ?? err);
  res.status(500).json({ error: 'internal_error' });
}
