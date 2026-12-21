// 矩阵测试编排器（SPEC §8）
// 行=已选模型，列=已启用密钥；按密钥并行：每个密钥 concurrency 个 worker
// 处理自己那一列，不同密钥互不阻塞；intervalMs 是同一密钥相邻请求
// 「启动时刻」的最小间隔（防单 key 限流），不再是全局串行等待。
// 单请求按静默时长超时；stop 后在飞请求允许完成、队列清空、stopped:true 落盘；
// 结果逐格写 state，落盘合并写且不阻塞测试循环，任务结束时强制刷盘。
import { request } from './httpclient.js';
import { classify, snippet } from './classify.js';
import { buildMatrixRequest, pickMainProtocol } from './probe.js';
import type { Store, CellResult, RepeatDetail } from './store.js';
import { clampRepeat } from './store.js';
import { finishTask, getTask, persistSnapshotThrottled, taskSignal } from './tasks.js';
import { logger } from './logger.js';

export interface RunTestOpts {
  modelIds?: string[]; // 未指定取全部 selected 模型
  keyIds?: string[]; // 未指定取全部启用的 key
  intervalMs?: number; // 默认取 config.testDefaults
  timeoutMs?: number; // 默认取 config.testDefaults
  repeat?: number; // M7：失败重试次数（总尝试上限）1–10，默认取 config.testDefaults.repeat
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((r) => {
    if (signal?.aborted) return r();
    const timer = setTimeout(r, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        r();
      },
      { once: true },
    );
  });
}

/**
 * 单密钥请求启动节流：同一密钥相邻两次请求启动至少间隔 intervalMs。
 * 并发 worker 共享一个 pacer 排队取号，等待不占 worker 的执行槽位之外的时间——
 * 响应慢时多个请求仍可重叠在飞，只是启动时刻被摊开。
 */
class KeyPacer {
  private nextStart = 0;
  private lastSent = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly intervalMs: number, private readonly signal?: AbortSignal) {}

  /** 请求实际发出（冷连接握手完成、数据刷到 socket）时记录，供间隔校正 */
  noteSent(): void {
    this.lastSent = Date.now();
  }

  async waitTurn(): Promise<void> {
    if (this.intervalMs <= 0) return;
    let wait = 0;
    const turn = this.chain.then(() => {
      const now = Date.now();
      wait = Math.max(0, this.nextStart - now);
      this.nextStart = Math.max(now, this.nextStart) + this.intervalMs;
    });
    this.chain = turn.catch(() => {});
    await turn;
    if (wait > 0) await sleep(wait, this.signal);
    // 冷连接时首请求实际发出比预定启动晚（握手耗时），服务端看到的间隔会缩水；
    // 按实际发出时刻再校正一次，保证服务端侧间隔也 ≥ intervalMs。
    const earliest = this.lastSent ? this.lastSent + this.intervalMs : 0;
    const remain = earliest - Date.now();
    if (remain > 0) await sleep(remain, this.signal);
  }
}

/** M7 §14：主字段 = 最后一次尝试。成功（ok/rate_limited）即停 → 成功那次必为最后一次；
 * 全败 → 最后一次失败结果（SPEC §14.3）。N=1 时与旧版单次完全一致。 */
export function summarizeCell(repeats: RepeatDetail[]): CellResult {
  const last = repeats[repeats.length - 1]!;
  return { ...last, repeats };
}

export async function runTest(store: Store, channelId: string, opts: RunTestOpts): Promise<void> {
  const task = getTask(channelId);
  if (!task) return;
  try {
    const found = store.getConfig().channels.find((c) => c.id === channelId);
    if (!found) { await finishTask(store, channelId, 'channel not found', task); return; }
    const ch = structuredClone(found); // 快照：运行中编辑不影响本次矩阵

    const defaults = store.getConfig().testDefaults;
    const intervalMs = opts.intervalMs ?? defaults.intervalMs;
    const timeoutMs = opts.timeoutMs ?? defaults.timeoutMs;
    const repeat = clampRepeat(opts.repeat ?? defaults.repeat);

    // 行：已选模型；列：已启用密钥
    const models = (opts.modelIds && opts.modelIds.length > 0
      ? ch.models.filter((m) => opts.modelIds!.includes(m.id))
      : ch.models.filter((m) => m.selected)
    );
    const enabledKeys = ch.keys.filter((k) => k.enabled);
    const keys = (opts.keyIds && opts.keyIds.length > 0
      ? enabledKeys.filter((k) => opts.keyIds!.includes(k.id))
      : enabledKeys
    );

    // 主协议 = 探测 ok 的第一个；无 ok 但目录非空时兜底 openai（分组限模型源上探测必 503）
    const probe = store.getState().channels[channelId]?.probe;
    const proto = pickMainProtocol(probe, ch.models.length > 0);
    if (!proto) {
      await finishTask(store, channelId, 'probe_first', task);
      return;
    }

    const total = models.length * keys.length;
    task.total = total;
    task.currentIndex = 0;

    if (models.length === 0 || keys.length === 0) {
      await finishTask(store, channelId, models.length === 0 ? 'no_selected_models' : 'no_enabled_keys', task);
      return;
    }

    const st = store.getState();
    if (!st.channels[channelId]) st.channels[channelId] = {};
    if (!st.channels[channelId].results) st.channels[channelId].results = {};

    task.completed = 0;
    task.currents = [];
    // 落盘不阻塞测试：合并写保证最终一致，finishTask 时 await 刷盘
    const persistSoon = () => persistSnapshotThrottled(store, channelId, task);

    const runCell = async (
      model: (typeof models)[number],
      key: (typeof keys)[number],
      index: number,
      pacer: KeyPacer,
    ): Promise<void> => {
      // M7 §14：失败重试语义——先发 1 次，cls ∈ {ok, rate_limited} 即定案；
      // 其余 cls 自动重试，最多共 repeat 次尝试（N=1 等价旧版单次），中途成功即停
      const repeats: RepeatDetail[] = [];
      let spec: ReturnType<typeof buildMatrixRequest>;
      try {
        spec = buildMatrixRequest(proto, ch.baseUrl, key.key, model.id);
      } catch {
        repeats.push({
          cls: 'error',
          latencyMs: 0,
          httpStatus: null,
          rawSnippet: '',
          at: new Date().toISOString(),
        });
        const cell = summarizeCell(repeats);
        if (!st.channels[channelId].results![model.id]) st.channels[channelId].results![model.id] = {};
        st.channels[channelId].results![model.id][key.id] = cell;
        task.completed = (task.completed ?? 0) + 1;
        persistSoon();
        return;
      }
      for (let n = 0; n < repeat; n++) {
        if (task.stopped) break;

        const cellRef = { modelId: model.id, keyId: key.id, index };
        task.current = cellRef;
        task.currentIndex = index;
        task.currents = [...(task.currents ?? []), cellRef];
        persistSoon();

        const startedAt = Date.now();
        try {
          const res = await request({
            url: spec.fetchUrl,
            method: spec.method,
            headers: spec.headers,
            body: spec.body,
            timeoutMs,
            insecure: ch.insecure,
            maxBodyBytes: 256 * 1024,
            signal: taskSignal(channelId),
            // 同一密钥请求启动节流（含格与格之间、重试请求之间）：
            // 在拿到全局并发槽位后等待，排队不会把启动时刻挤到一起
            beforeSend: () => pacer.waitTurn(),
            onSent: () => pacer.noteSent(),
          });
          const latency = Date.now() - startedAt;
          const detail: RepeatDetail = {
            cls: classify({ httpStatus: res.status, body: res.body, timedOut: res.timedOut, okMarkers: spec.okMarkers }),
            latencyMs: latency,
            httpStatus: res.status,
            rawSnippet: snippet(res.body, [key.key]),
            at: new Date().toISOString(),
          };
          repeats.push(detail);
          if (detail.cls === 'ok' || detail.cls === 'rate_limited') break; // 成功即停
        } finally {
          task.currents = (task.currents ?? []).filter((c) => c !== cellRef);
        }
      }
      if (repeats.length === 0) return; // stop 发生在本格开始前

      const cell = summarizeCell(repeats);
      if (!st.channels[channelId].results![model.id]) st.channels[channelId].results![model.id] = {};
      st.channels[channelId].results![model.id][key.id] = cell;
      task.completed = (task.completed ?? 0) + 1;
      persistSoon();
    };

    // 按密钥并行：每密钥 concurrency 个 worker 消费自己那一列（模型顺序不变），
    // 不同密钥完全并行。index 仍按行优先编号，与旧版一致。
    await Promise.all(
      keys.flatMap((key, keyIdx) => {
        const pacer = new KeyPacer(intervalMs, taskSignal(channelId));
        const workers = Math.max(1, Math.min(16, Math.floor(key.concurrency) || 1, models.length));
        let cursor = 0;
        return Array.from({ length: workers }, async () => {
          while (!task.stopped) {
            const modelIdx = cursor++;
            if (modelIdx >= models.length) return;
            await runCell(models[modelIdx]!, key, modelIdx * keys.length + keyIdx, pacer);
          }
        });
      }),
    );

    st.channels[channelId].lastTestAt = new Date().toISOString();
    await store.saveState().catch(() => {});
    if (task.stopped) {
      logger.info(`test stopped channel=${channelId} at ${task.completed ?? 0}/${total}`);
    } else {
      logger.info(`test done channel=${channelId}`, { total });
    }
    await finishTask(store, channelId, undefined, task);
  } catch (e) {
    logger.error('test failed', { error: (e as Error).message });
    await finishTask(store, channelId, (e as Error).message, task);
  }
}
