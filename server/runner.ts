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
import { finishTask, gateForKey, getTask, persistSnapshotThrottled, taskSignal } from './tasks.js';
import { parseRetryAfterMs, type RateGate } from './ratelimit.js';
import { logger } from './logger.js';

export interface RunTestOpts {
  modelIds?: string[]; // 未指定取全部 selected 模型
  keyIds?: string[]; // 未指定取全部启用的 key
  intervalMs?: number; // 默认取 config.testDefaults
  timeoutMs?: number; // 默认取 config.testDefaults
  repeat?: number; // M7：失败重试次数（总尝试上限）1–10，默认取 config.testDefaults.repeat
  skipFreshMinutes?: number; // 跳过该分钟数内已 ok 的格子（不发请求）
  keyScope?: 'first' | 'all'; // first=只测第一把启用的密钥（默认省请求），all=全部启用的密钥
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
    const scopedKeys = (opts.keyIds && opts.keyIds.length > 0
      ? enabledKeys.filter((k) => opts.keyIds!.includes(k.id))
      : enabledKeys
    );
    const keys = opts.keyScope === 'all' ? scopedKeys : scopedKeys.slice(0, 1);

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
      gate: RateGate,
    ): Promise<void> => {
      const writeCell = (detail: RepeatDetail) => {
        if (!st.channels[channelId].results![model.id]) st.channels[channelId].results![model.id] = {};
        st.channels[channelId].results![model.id][key.id] = summarizeCell([detail]);
        task.completed = (task.completed ?? 0) + 1;
        persistSoon();
      };
      // 跳过近期已 ok 的格子：不发请求，保留原结果
      const existing = st.channels[channelId].results![model.id]?.[key.id];
      if (opts.skipFreshMinutes && existing?.cls === 'ok'
          && Date.now() - Date.parse(existing.at) < opts.skipFreshMinutes * 60000) {
        task.completed = (task.completed ?? 0) + 1;
        persistSoon();
        return;
      }
      // 复用探测结果：主协议探测（非 gemini 列表探测）用的模型+第一个启用密钥，
      // 请求与矩阵格子等价且在 10 分钟内，直接填格不重发
      const probeHit = proto !== 'gemini' ? probe?.[proto] : undefined;
      if (probeHit?.cls === 'ok' && probeHit.model === model.id
          && key.id === enabledKeys[0]?.id
          && Date.now() - Date.parse(probeHit.at) < 10 * 60000) {
        writeCell({
          cls: probeHit.cls, latencyMs: probeHit.latencyMs,
          httpStatus: probeHit.httpStatus, rawSnippet: probeHit.rawSnippet, at: probeHit.at,
        });
        return;
      }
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
        // 429 暂停续跑：等窗口恢复后重发本格，最多 2 轮；不占 repeat 名额
        for (let rlRound = 0; ; rlRound++) {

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
            beforeSend: gate.beforeSend,
            onSent: gate.onSent,
          });
          const latency = Date.now() - startedAt;
          const detail: RepeatDetail = {
            cls: classify({ httpStatus: res.status, body: res.body, timedOut: res.timedOut, okMarkers: spec.okMarkers }),
            latencyMs: latency,
            httpStatus: res.status,
            rawSnippet: snippet(res.body, [key.key]),
            at: new Date().toISOString(),
          };
          gate.noteResult(res.status, res.headers);
          if (detail.cls === 'rate_limited' && rlRound < 2 && !task.stopped) {
            const waitMs = parseRetryAfterMs(res.headers) ?? gate.effectiveIntervalMs();
            await sleep(Math.max(waitMs, 1000), taskSignal(channelId));
            if (!task.stopped) continue; // 窗口恢复后重发，不记为一次尝试
          }
          repeats.push(detail);
          break;
        } finally {
          task.currents = (task.currents ?? []).filter((c) => c !== cellRef);
        }
        }
        const lastDetail = repeats[repeats.length - 1];
        if (lastDetail && (lastDetail.cls === 'ok' || lastDetail.cls === 'rate_limited')) break;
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
        const gate = gateForKey(store, channelId, ch.baseUrl, key, intervalMs, taskSignal(channelId));
        const workers = Math.max(1, Math.min(16, Math.floor(key.concurrency) || 1, models.length));
        let cursor = 0;
        return Array.from({ length: workers }, async () => {
          while (!task.stopped) {
            const modelIdx = cursor++;
            if (modelIdx >= models.length) return;
            await runCell(models[modelIdx]!, key, modelIdx * keys.length + keyIdx, gate);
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
