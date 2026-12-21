// runner.ts 测试：D1 串行 / D2 中断 / D3 静默超时 / D4 429 与只选可用 / D7 互斥（ACCEPTANCE）
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type CellResult, type ProbeResult } from './store.js';
import { runTest, summarizeCell } from './runner.js';
import { acquireTask, stopAllTasks, stopTask, getTask, runProbe } from './tasks.js';
import { startMock, type MockUpstream } from './mockupstream.js';

const KEY = 'sk-test-0000abcdefgh';
const mocks: MockUpstream[] = [];
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(mocks.map((m) => m.close()));
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

async function start(handler: Parameters<typeof startMock>[0]): Promise<MockUpstream> {
  const m = await startMock(handler);
  mocks.push(m);
  return m;
}

function okBody(): string {
  return JSON.stringify({ choices: [{ message: { content: 'pong' } }] });
}

async function setupChannel(mock: MockUpstream, modelIds: string[], concurrency = 1) {
  const dataDir = await mkdtemp(join(tmpdir(), 'api-check-runner-'));
  dirs.push(dataDir);
  const store = new Store(dataDir);
  await store.init();
  const now = new Date().toISOString();
  store.getConfig().channels.push({
    id: 'c1',
    name: 'mock',
    baseUrl: `${mock.baseUrl}/v1`,
    insecure: false,
    enabled: true,
    createdAt: now,
    keys: ['k1', 'k2'].map((id, i) => ({
      id,
      label: `key${i + 1}`,
      key: `${KEY}-${id}`,
      enabled: true,
      concurrency,
      createdAt: now,
    })),
    models: modelIds.map((id) => ({ id, selected: true, source: 'catalog' as const })),
  });
  const probe: Record<string, ProbeResult> = {
    openai: { url: `${mock.baseUrl}/v1/chat/completions`, cls: 'ok', latencyMs: 1, httpStatus: 200, rawSnippet: '', at: now },
  };
  store.getState().channels['c1'] = { probe };
  await store.saveConfig();
  await store.saveState();
  return { store, channelId: 'c1', keyIds: ['k1', 'k2'] as const };
}

describe('runTest', () => {
  it('keyScope 默认仅第一把启用的密钥，all 才测全部', async () => {
    const m = await start((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(okBody());
    });
    const { store, channelId } = await setupChannel(m, ['m1', 'm2']);
    acquireTask(channelId, 'test', 0);
    await runTest(store, channelId, { intervalMs: 0, timeoutMs: 3000 });
    expect(m.requests).toHaveLength(2); // 2 模型 × 1 把密钥
    acquireTask(channelId, 'test', 0);
    await runTest(store, channelId, { intervalMs: 0, timeoutMs: 3000, keyScope: 'all' });
    expect(m.requests).toHaveLength(2 + 4);
  });

  it('D1 按密钥并行：同密钥启动间隔 ≥ intervalMs，不同密钥不互相等待', async () => {
    const arrivals: Array<{ at: number; auth: string }> = [];
    const m = await start((req, res) => {
      arrivals.push({ at: Date.now(), auth: String(req.headers.authorization ?? '') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(okBody());
    });
    const { store, channelId } = await setupChannel(m, ['m1', 'm2']);
    acquireTask(channelId, 'test', 0);
    const t0 = Date.now();
    await runTest(store, channelId, { intervalMs: 250, timeoutMs: 3000, keyScope: 'all' });
    const elapsed = Date.now() - t0;
    expect(arrivals).toHaveLength(4);
    // 同一密钥相邻启动间隔 ≥ intervalMs（10ms 计时容差）
    for (const id of ['k1', 'k2']) {
      const times = arrivals.filter((a) => a.auth.endsWith(`-${id}`)).map((a) => a.at);
      expect(times).toHaveLength(2);
      expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(240);
    }
    // 两密钥并行：总耗时远小于旧版全局串行的 3×250ms 等待
    expect(elapsed).toBeLessThan(600);
    const results = store.getState().channels['c1']!.results!;
    expect(Object.keys(results).sort()).toEqual(['m1', 'm2']);
    expect(results['m1']!['k1']!.cls).toBe('ok');
    expect(store.getState().channels['c1']!.lastTestAt).toBeTruthy();
  });

  it('密钥 concurrency>1：同密钥多格重叠在飞', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const m = await start((_req, res) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => {
        inFlight--;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(okBody());
      }, 150);
    });
    const { store, channelId } = await setupChannel(m, ['m1', 'm2', 'm3', 'm4'], 4);
    acquireTask(channelId, 'test', 0);
    const t0 = Date.now();
    await runTest(store, channelId, { intervalMs: 0, timeoutMs: 3000, keyIds: ['k1'] });
    const elapsed = Date.now() - t0;
    expect(m.requests).toHaveLength(4);
    expect(maxInFlight).toBeGreaterThanOrEqual(3);
    // 串行需 ≥600ms，并发 4 应一波完成
    expect(elapsed).toBeLessThan(450);
    expect(getTask(channelId)!.completed).toBe(4);
  });

  it('D2 中断：队列清空、stopped 落盘、已完成格保留、无僵尸请求', async () => {
    const m = await start((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(okBody());
      }, 100);
    });
    const { store, channelId } = await setupChannel(m, ['m1', 'm2', 'm3']);
    acquireTask(channelId, 'test', 0);
    const runP = runTest(store, channelId, { intervalMs: 60, timeoutMs: 3000, keyScope: 'all' });
    // 两密钥并行：约 100ms 完成第一行、第二行在飞；此时中断应保留已完成格、清队列
    await new Promise((r) => setTimeout(r, 150));
    expect(stopTask(channelId)).toBe(true);
    await runP;
    const task = getTask(channelId)!;
    expect(task.running).toBe(false);
    expect(task.stopped).toBe(true);
    const snap = store.getState().channels['c1']!.task!;
    expect(snap.running).toBe(false);
    expect(snap.stopped).toBe(true);
    const results = store.getState().channels['c1']!.results!;
    const cells: CellResult[] = Object.values(results).flatMap((row) => Object.values(row));
    expect(cells.length).toBe(m.requests.length);
    expect(cells.length).toBeGreaterThan(0);
    expect(cells.length).toBeLessThan(6);
    await new Promise((r) => setTimeout(r, 300));
    expect(m.requests.length).toBe(cells.length);
  });

  it('D3 头已到、body 挂住 → 按 timeoutMs 判 timeout（非等满整体计时）', async () => {
    const m = await start((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"choices":[');
    });
    const { store, channelId } = await setupChannel(m, ['m1']);
    acquireTask(channelId, 'test', 0);
    const t0 = Date.now();
    await runTest(store, channelId, { intervalMs: 0, timeoutMs: 1500, keyScope: 'all' });
    const elapsed = Date.now() - t0;
    const cell = store.getState().channels['c1']!.results!['m1']!['k1']!;
    expect(cell.cls).toBe('timeout');
    expect(elapsed).toBeLessThan(6000);
  });

  it('D3 正常慢响应（小间隔吐字节、总时长 > timeoutMs）不被误杀', async () => {
    const m = await start((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const payload = okBody() + ' '.repeat(10);
      let i = 0;
      const timer = setInterval(() => {
        if (i < payload.length) res.write(payload[i++]);
        else {
          clearInterval(timer);
          res.end();
        }
      }, 50);
    });
    const { store, channelId } = await setupChannel(m, ['m1']);
    acquireTask(channelId, 'test', 0);
    await runTest(store, channelId, { intervalMs: 0, timeoutMs: 1000, keyScope: 'all' });
    const cell = store.getState().channels['c1']!.results!['m1']!['k1']!;
    expect(cell.cls).toBe('ok');
    expect(cell.latencyMs).toBeGreaterThan(1000);
  }, 15000);

  it('D4 429 → rate_limited；只选可用保留 429 模型、剔除其他失败', async () => {
    const m = await start((_req, res, body) => {
      let model = '';
      try {
        model = (JSON.parse(body) as { model: string }).model;
      } catch {
        /* ignore */
      }
      if (model === 'm-429') {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
        res.end('{"error":{"message":"MOCK_RATE_LIMITED"}}');
      } else if (model === 'm-auth') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{"error":{"message":"MOCK_AUTH_FAIL"}}');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(okBody());
      }
    });
    const { store, channelId, keyIds } = await setupChannel(m, ['m-ok', 'm-429', 'm-auth']);
    acquireTask(channelId, 'test', 0);
    await runTest(store, channelId, { intervalMs: 10, timeoutMs: 3000, keyScope: 'all' });
    const results = store.getState().channels['c1']!.results!;
    expect(results['m-ok']![keyIds[0]]!.cls).toBe('ok');
    expect(results['m-429']![keyIds[0]]!.cls).toBe('rate_limited');
    expect(results['m-auth']![keyIds[0]]!.cls).toBe('auth');
    // 「只选可用」口径：ok / rate_limited 保留，其余剔除
    const keep = ['m-ok', 'm-429', 'm-auth'].filter((id) =>
      Object.values(results[id]!).some((c) => c.cls === 'ok' || c.cls === 'rate_limited'),
    );
    expect(keep).toEqual(['m-ok', 'm-429']);
  }, 30000);

  it('全部协议非 ok 且目录为空 → 拒绝启动，报 probe_first', async () => {
    const m = await start((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    const { store, channelId } = await setupChannel(m, []);
    delete store.getState().channels['c1']!.probe;
    acquireTask(channelId, 'test', 0);
    await runTest(store, channelId, { intervalMs: 0, timeoutMs: 2000, keyScope: 'all' });
    const task = getTask(channelId)!;
    expect(task.running).toBe(false);
    expect(task.error).toBe('probe_first');
    expect(m.requests).toHaveLength(0);
  });

  it('无探测 ok 但目录非空 → 放行启动，主协议兜底 openai（分组限模型源）', async () => {
    const m = await start((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(okBody());
    });
    const { store, channelId } = await setupChannel(m, ['crowllm-model-1']);
    // 模拟四协议全 error（占位模型触发 503）但目录非空
    const now = new Date().toISOString();
    const probe: Record<string, ProbeResult> = {
      openai: { url: '', cls: 'error', latencyMs: 1, httpStatus: 503, rawSnippet: '', at: now },
      responses: { url: '', cls: 'error', latencyMs: 1, httpStatus: 503, rawSnippet: '', at: now },
      anthropic: { url: '', cls: 'error', latencyMs: 1, httpStatus: 503, rawSnippet: '', at: now },
      gemini: { url: '', cls: 'error', latencyMs: 1, httpStatus: 503, rawSnippet: '', at: now },
    };
    store.getState().channels['c1']!.probe = probe;
    acquireTask(channelId, 'test', 0);
    await runTest(store, channelId, { intervalMs: 0, timeoutMs: 2000, keyScope: 'all' });
    const task = getTask(channelId)!;
    expect(task.running).toBe(false);
    expect(task.error).toBeUndefined();
    // 主协议为 openai：请求打到 /chat/completions
    expect(m.requests).toHaveLength(2); // 1 model × 2 keys
    for (const r of m.requests) {
      expect(r.url).toContain('/chat/completions');
    }
    const cell = store.getState().channels['c1']!.results!['crowllm-model-1']!['k1']!;
    expect(cell.cls).toBe('ok');
  });

  it('D7 互斥：矩阵运行中再占用 probe/catalog/test 一律被拒（routes 映射 409）', async () => {
    const m = await start(() => {
      /* 挂住不响应 */
    });
    const { store, channelId } = await setupChannel(m, ['m1', 'm2']);
    acquireTask(channelId, 'test', 0);
    const runP = runTest(store, channelId, { intervalMs: 10, timeoutMs: 800, keyScope: 'all' });
    await new Promise((r) => setTimeout(r, 100));
    expect(acquireTask(channelId, 'probe', 4)).toBeNull();
    expect(acquireTask(channelId, 'catalog', 1)).toBeNull();
    expect(acquireTask(channelId, 'test', 0)).toBeNull();
    stopAllTasks();
    await runP;
    expect(acquireTask(channelId, 'probe', 4)).not.toBeNull();
  });
});

describe('M5 探测可指定模型（G5）', () => {
  it('指定模型 → 探测请求体 model=该值，单候选不换候选循环', async () => {
    const m = await start((_req, res, body) => {
      let model = '';
      try { model = (JSON.parse(body) as { model: string }).model; } catch { /* ignore */ }
      if (model === 'user-model') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('MOCK_USER_MODEL_500');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(okBody());
      }
    });
    // 目录非空（含 cat-model）：若误走目录候选循环会换候选，这里必须单候选
    const { store, channelId } = await setupChannel(m, ['cat-model']);
    acquireTask(channelId, 'probe', 4);
    await runProbe(store, channelId, { model: 'user-model' });
    const chatReqs = m.requests.filter((q) => q.url.endsWith('/chat/completions'));
    expect(chatReqs).toHaveLength(1);
    expect(JSON.parse(chatReqs[0]!.body ?? '{}')).toMatchObject({ model: 'user-model' });
    const probeState = store.getState().channels['c1']!.probe!;
    expect(probeState.openai.cls).toBe('error');
    expect(probeState.openai.model).toBe('user-model');
  });

  it('留空 → 目录非空时只测首候选，不换候选多发请求', async () => {
    const m = await start((_req, res, body) => {
      let model = '';
      try { model = (JSON.parse(body) as { model: string }).model; } catch { /* ignore */ }
      if (model === 'cat-model') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('MOCK_CAT_MODEL_500');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(okBody());
      }
    });
    const { store, channelId } = await setupChannel(m, ['cat-model', 'cat-model-2']);
    acquireTask(channelId, 'probe', 4);
    await runProbe(store, channelId);
    const chatReqs = m.requests.filter((q) => q.url.endsWith('/chat/completions'));
    expect(chatReqs).toHaveLength(1);
    const probeState = store.getState().channels['c1']!.probe!;
    expect(probeState.openai.cls).toBe('error');
    expect(probeState.openai.model).toBe('cat-model');
  });
});

describe('M7 失败重试语义（I1–I3，取代 §12.1 连通率）', () => {
  it('I2 首次 ok 仅 1 次请求；429 暂停续跑至多 2 轮后定案 rate_limited', async () => {
    const m = await start((_req, res, body) => {
      let model = '';
      try { model = (JSON.parse(body) as { model: string }).model; } catch { /* ignore */ }
      if (model === 'm-429') {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
        res.end('{}');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(okBody());
      }
    });
    const { store, channelId, keyIds } = await setupChannel(m, ['m-ok', 'm-429']);
    acquireTask(channelId, 'test', 0);
    await runTest(store, channelId, { intervalMs: 5, timeoutMs: 3000, repeat: 3, keyScope: 'all' });
    // m-ok 2 密钥各 1 次；m-429 每格首发+2 轮续跑=3 次 ×2 密钥 → 共 8 请求
    expect(m.requests).toHaveLength(8);
    const results = store.getState().channels['c1']!.results!;
    for (const keyId of keyIds) {
      const okCell = results['m-ok']![keyId]!;
      expect(okCell.repeats).toHaveLength(1);
      expect(okCell.cls).toBe('ok');
      const limitedCell = results['m-429']![keyId]!;
      expect(limitedCell.cls).toBe('rate_limited');
      expect(limitedCell.repeats).toHaveLength(1);
    }
  }, 30000);

  it('I1 N=3：首两次 503 第三次 200 → 最终 ok，延迟=成功那次真实值，重试 2 次后成功', async () => {
    let n = 0;
    const m = await start((_req, res) => {
      n++;
      if (n < 3) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('MOCK_503');
      } else {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(okBody());
        }, 40);
      }
    });
    const { store, channelId, keyIds } = await setupChannel(m, ['m1']);
    acquireTask(channelId, 'test', 0);
    await runTest(store, channelId, { intervalMs: 5, timeoutMs: 3000, repeat: 3, keyIds: [keyIds[0]] });
    expect(m.requests).toHaveLength(3);
    const cell = store.getState().channels['c1']!.results!['m1']![keyIds[0]]!;
    expect(cell.repeats).toHaveLength(3);
    expect(cell.repeats!.map((r) => r.httpStatus)).toEqual([503, 503, 200]);
    expect(cell.cls).toBe('ok');
    // 主字段=成功那次（最后一次）：延迟与第三次明细一致
    expect(cell.latencyMs).toBe(cell.repeats![2]!.latencyMs);
    expect(cell.latencyMs).toBeGreaterThanOrEqual(40);
    expect(cell.httpStatus).toBe(200);
  });

  it('I1 N=2 同场景全败 → 显示最后一次失败（503），仅 2 次请求', async () => {
    let n = 0;
    const m = await start((_req, res) => {
      n++;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(`MOCK_503_${n}`);
    });
    const { store, channelId, keyIds } = await setupChannel(m, ['m1']);
    acquireTask(channelId, 'test', 0);
    await runTest(store, channelId, { intervalMs: 5, timeoutMs: 3000, repeat: 2, keyIds: [keyIds[0]] });
    expect(m.requests).toHaveLength(2); // 第三次 200 永不发生
    const cell = store.getState().channels['c1']!.results!['m1']![keyIds[0]]!;
    expect(cell.repeats).toHaveLength(2);
    expect(cell.cls).toBe('error');
    expect(cell.httpStatus).toBe(503);
    expect(cell.latencyMs).toBe(cell.repeats![1]!.latencyMs);
    expect(cell.rawSnippet).toBe('MOCK_503_2');
  });

  it('I3 重试间隔：重试请求与首次间隔 ≥ intervalMs', async () => {
    const arrivals: number[] = [];
    const m = await start((_req, res) => {
      arrivals.push(Date.now());
      if (arrivals.length === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('MOCK_503');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(okBody());
      }
    });
    const { store, channelId, keyIds } = await setupChannel(m, ['m1']);
    acquireTask(channelId, 'test', 0);
    await runTest(store, channelId, { intervalMs: 250, timeoutMs: 3000, repeat: 3, keyIds: [keyIds[0]] });
    expect(arrivals).toHaveLength(2); // 第二次成功即停
    expect(arrivals[1]! - arrivals[0]!).toBeGreaterThanOrEqual(240); // 10ms 计时容差
    const cell = store.getState().channels['c1']!.results!['m1']![keyIds[0]]!;
    expect(cell.cls).toBe('ok');
    expect(cell.repeats).toHaveLength(2); // 1 次重试后成功
  });

  it('summarizeCell：主字段=最后一次尝试（成功即停；全败取最后一次失败）', () => {
    const mk = (cls: CellResult['cls'], status: number | null = 200) => ({
      cls, latencyMs: 1, httpStatus: status, rawSnippet: '', at: '',
    });
    // 重试 2 次后成功：主字段=第三次（ok）
    const a = summarizeCell([mk('error', 503), mk('error', 503), mk('ok')]);
    expect(a.cls).toBe('ok');
    expect(a.httpStatus).toBe(200);
    expect(a.repeats).toHaveLength(3);
    // 全败：主字段=最后一次失败
    const b = summarizeCell([mk('timeout'), mk('timeout')]);
    expect(b.cls).toBe('timeout');
    expect(b.repeats).toHaveLength(2);
    // N=1：主字段=该次结果
    const c = summarizeCell([mk('rate_limited', 429)]);
    expect(c.cls).toBe('rate_limited');
    expect(c.httpStatus).toBe(429);
    expect(c.repeats).toHaveLength(1);
  });

  it('N=1 形态与旧版一致：repeats 长度=1，主字段等于该次结果', async () => {
    const m = await start((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(okBody());
    });
    const { store, channelId, keyIds } = await setupChannel(m, ['m1']);
    acquireTask(channelId, 'test', 0);
    await runTest(store, channelId, { intervalMs: 5, timeoutMs: 3000, repeat: 1, keyScope: 'all' });
    const cell = store.getState().channels['c1']!.results!['m1']![keyIds[0]]!;
    expect(cell.repeats).toHaveLength(1);
    expect(cell.cls).toBe('ok');
    expect(cell.latencyMs).toBe(cell.repeats![0]!.latencyMs);
  });
});
