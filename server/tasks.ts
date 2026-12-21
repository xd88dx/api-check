// 后台任务管理（SPEC §3）：单渠道同一时刻只允许一个任务（探测/目录/矩阵互斥），
// 占用中再发起返回 409。任务异步执行，前端轮询 GET /channels/:id/task。
import type { Store, TaskSnapshot } from './store.js';
import { probeAll } from './probe.js';
import { fetchCatalog, mergeCatalog } from './catalog.js';
import { logger } from './logger.js';
import { rateGateFor, type RateGate } from './ratelimit.js';

/** 为渠道某密钥建共享限速门：自适应间隔播种自密钥 learnedIntervalMs，变化时落盘回密钥 */
export function gateForKey(
  store: Store,
  channelId: string,
  baseUrl: string,
  key: { id: string; key: string; learnedIntervalMs?: number },
  baseIntervalMs: number,
  signal?: AbortSignal,
): RateGate {
  return rateGateFor(baseUrl, key.key, {
    baseIntervalMs,
    signal,
    seedMs: key.learnedIntervalMs,
    onAdapt: (ms) => {
      const ch = store.getConfig().channels.find((c) => c.id === channelId);
      const k = ch?.keys.find((x) => x.id === key.id);
      if (k && k.learnedIntervalMs !== ms) {
        k.learnedIntervalMs = ms;
        void store.saveConfig().catch(() => {});
      }
    },
  });
}

export type TaskType = 'probe' | 'catalog' | 'test';

export interface CurrentCell {
  modelId: string;
  keyId: string;
  index: number;
}

export interface TaskState {
  type: TaskType;
  running: boolean;
  stopped: boolean;
  currentIndex: number;
  total: number;
  /** 矩阵已完成格数（进度以此为准，并发下 current.index 不再单调） */
  completed?: number;
  current?: CurrentCell;
  /** 矩阵并发时所有在飞格（current 保留为最近启动的一格，兼容旧前端/快照） */
  currents?: CurrentCell[];
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

const tasks = new Map<string, TaskState>(); // channelId -> task (memory only)
const aborters = new Map<string, AbortController>(); // channelId -> 当前任务的取消控制器

export function taskSignal(channelId: string): AbortSignal | undefined {
  return aborters.get(channelId)?.signal;
}

export function anyTaskRunning(): boolean {
  return [...tasks.values()].some((t) => t.running);
}

export function isTaskRunning(channelId: string): boolean {
  return tasks.get(channelId)?.running === true;
}

export function getTask(channelId: string): TaskState | undefined {
  return tasks.get(channelId);
}

/** 尝试占用渠道任务位；若已有运行中的任务返回 null（调用方应返回 409） */
export function acquireTask(channelId: string, type: TaskType, total: number): TaskState | null {
  const existing = tasks.get(channelId);
  if (existing?.running) return null;
  const task: TaskState = {
    type,
    running: true,
    stopped: false,
    currentIndex: 0,
    total,
    startedAt: new Date().toISOString(),
  };
  tasks.set(channelId, task);
  aborters.set(channelId, new AbortController());
  return task;
}

/** 停止指定渠道的运行中任务（任意类型）：标记 stopped 并 abort 在飞请求 */
export function stopTask(channelId: string): boolean {
  const task = tasks.get(channelId);
  if (!task?.running) return false;
  task.stopped = true;
  aborters.get(channelId)?.abort();
  return true;
}

/** 关机时停止全部任务 */
export function stopAllTasks(): number {
  let n = 0;
  for (const [channelId, task] of tasks) {
    if (task.running && stopTask(channelId)) n++;
  }
  return n;
}

/** 任务快照落盘（state.channels[id].task，SPEC §5/§8） */
export async function persistSnapshot(store: Store, channelId: string, task: TaskState): Promise<void> {
  const st = store.getState();
  if (!st.channels[channelId]) return;
  const snap: TaskSnapshot = {
    type: task.type,
    running: task.running,
    stopped: task.stopped,
    total: task.total,
    ...(task.current ? { current: { ...task.current } } : {}),
  };
  st.channels[channelId].task = snap;
  await store.saveState();
}

const lastPersistAt = new Map<string, number>();

/** 节流落盘：矩阵逐格调用时至多每秒写一次 state，避免全量写放大 */
export function persistSnapshotThrottled(store: Store, channelId: string, task: TaskState): void {
  const now = Date.now();
  if (now - (lastPersistAt.get(channelId) ?? 0) < 1000) return;
  lastPersistAt.set(channelId, now);
  void persistSnapshot(store, channelId, task).catch(() => {});
}

/**
 * 结束任务并落盘快照。expected 为启动时的任务对象：身份不一致说明该任务
 * 已被新任务取代，旧任务的收尾不得误杀新任务。
 */
export async function finishTask(
  store: Store,
  channelId: string,
  error?: string,
  expected?: TaskState,
): Promise<void> {
  const task = tasks.get(channelId);
  if (!task) return;
  if (expected && task !== expected) return;
  task.running = false;
  task.currents = [];
  if (error) task.error = error;
  task.finishedAt = new Date().toISOString();
  lastPersistAt.delete(channelId);
  await persistSnapshot(store, channelId, task).catch(() => {});
}

/** 启动探测任务（取第一个启用的 key；无 key 报错）。指定 model 时四协议全部用该模型（单候选），不走目录候选循环。 */
export async function runProbe(store: Store, channelId: string, opts?: { model?: string }): Promise<void> {
  const task = tasks.get(channelId);
  if (!task) return;
  try {
    const found = store.getConfig().channels.find((c) => c.id === channelId);
    if (!found) { await finishTask(store, channelId, 'channel not found', task); return; }
    const ch = structuredClone(found); // 快照：运行中编辑不影响本次任务
    const key = ch.keys.find((k) => k.enabled);
    if (!key) { await finishTask(store, channelId, 'no key configured', task); return; }
    const override = opts?.model?.trim();
    // 候选优先已勾选且非过期模型，其次其余目录模型
    const candidates = [
      ...ch.models.filter((m) => m.selected && !m.stale),
      ...ch.models.filter((m) => !m.selected && !m.stale),
    ].map((m) => m.id);
    const probeOpts = override
      ? { model: override }
      : (candidates.length > 0 ? { model: candidates.slice(0, 3) } : {});
    const results = await probeAll({
      baseUrl: ch.baseUrl,
      apiKey: key.key,
      insecure: ch.insecure,
      timeoutMs: store.getConfig().testDefaults.timeoutMs,
      signal: taskSignal(channelId),
      gate: gateForKey(store, channelId, ch.baseUrl, key,
        store.getConfig().testDefaults.intervalMs, taskSignal(channelId)),
      ...probeOpts,
    });
    if (task.stopped) { await finishTask(store, channelId, undefined, task); return; }
    if (!store.getConfig().channels.some((c) => c.id === channelId)) {
      await finishTask(store, channelId, 'channel not found', task);
      return;
    }
    const state = store.getState();
    if (!state.channels[channelId]) state.channels[channelId] = {};
    state.channels[channelId].probe = results;
    await store.saveState();
    logger.info(`probe done channel=${channelId}`, {
      cls: Object.fromEntries(Object.entries(results).map(([p, r]) => [p, r.cls])),
    });
    await finishTask(store, channelId, undefined, task);
  } catch (e) {
    logger.error('probe failed', { error: (e as Error).message });
    await finishTask(store, channelId, (e as Error).message, task);
  }
}

/** 启动目录拉取任务（取第一个启用的 key） */
export async function runCatalog(store: Store, channelId: string): Promise<void> {
  const task = tasks.get(channelId);
  if (!task) return;
  try {
    const found = store.getConfig().channels.find((c) => c.id === channelId);
    if (!found) { await finishTask(store, channelId, 'channel not found', task); return; }
    const ch = structuredClone(found);
    const key = ch.keys.find((k) => k.enabled);
    if (!key) { await finishTask(store, channelId, 'no key configured', task); return; }
    const probe = store.getState().channels[channelId]?.probe;
    const result = await fetchCatalog({
      baseUrl: ch.baseUrl,
      apiKey: key.key,
      insecure: ch.insecure,
      timeoutMs: store.getConfig().testDefaults.timeoutMs,
      probe,
      signal: taskSignal(channelId),
      gate: gateForKey(store, channelId, ch.baseUrl, key,
        store.getConfig().testDefaults.intervalMs, taskSignal(channelId)),
    });
    if (task.stopped) { await finishTask(store, channelId, undefined, task); return; }
    if (!result.ok) {
      // 失败/空目录：明确报错，保留现有目录
      await finishTask(store, channelId, `catalog_failed: ${result.error ?? 'unknown'}`, task);
      return;
    }
    const cfg = store.getConfig();
    const idx = cfg.channels.findIndex((c) => c.id === channelId);
    if (idx < 0) { await finishTask(store, channelId, 'channel not found', task); return; }
    cfg.channels[idx].models = mergeCatalog(cfg.channels[idx].models, result.models);
    await store.saveConfig();
    const st = store.getState();
    if (!st.channels[channelId]) st.channels[channelId] = {};
    st.channels[channelId].catalogAt = new Date().toISOString();
    await store.saveState();
    logger.info(`catalog done channel=${channelId}`, { count: result.models.length });
    await finishTask(store, channelId, undefined, task);
  } catch (e) {
    logger.error('catalog failed', { error: (e as Error).message });
    await finishTask(store, channelId, (e as Error).message, task);
  }
}
