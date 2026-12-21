// 2026-12-21 全项目审计修复的回归测试：网络截止/重定向、落盘安全、会话鉴权、校验钳制
import { describe, it, expect, afterAll } from 'vitest';
import express from 'express';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from './httpclient.js';
import { Store, clampTestDefaults } from './store.js';
import { createRouter, errorHandler } from './routes.js';
import { normalizeChannels } from './gistsync.js';
import { snippet } from './classify.js';
import { startMock, type MockUpstream } from './mockupstream.js';

const mocks: MockUpstream[] = [];
const dirs: string[] = [];
const servers: ReturnType<express.Express['listen']>[] = [];
afterAll(async () => {
  await Promise.all(mocks.map((m) => m.close()));
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

async function mock(handler: Parameters<typeof startMock>[0]) {
  const m = await startMock(handler);
  mocks.push(m);
  return m;
}

describe('httpclient 审计修复', () => {
  it('慢滴响应被总截止时间截断，不永久占用', async () => {
    const m = await mock((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const timer = setInterval(() => res.write(' '), 100);
      res.on('close', () => clearInterval(timer));
    });
    const t0 = Date.now();
    const r = await request({
      url: new URL(`${m.baseUrl}/v1/chat/completions`),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      timeoutMs: 1000,
      deadlineMs: 1200,
    });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('跟随同域重定向；跨域重定向剥离 Authorization', async () => {
    const target = await mock((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    const source = await mock((req, res) => {
      if (req.url === '/same') {
        res.writeHead(302, { Location: '/final' });
        res.end();
      } else if (req.url === '/cross') {
        res.writeHead(302, { Location: `${target.baseUrl}/final?key=secret` });
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      }
    });
    const same = await request({
      url: new URL(`${source.baseUrl}/same`),
      method: 'GET',
      headers: { Authorization: 'Bearer k' },
      timeoutMs: 3000,
    });
    expect(same.status).toBe(200);
    const cross = await request({
      url: new URL(`${source.baseUrl}/cross`),
      method: 'GET',
      headers: { Authorization: 'Bearer k' },
      timeoutMs: 3000,
    });
    expect(cross.status).toBe(200);
    expect(target.requests[0]!.headers.authorization).toBeUndefined();
    expect(target.requests[0]!.url).not.toContain('secret');
  });

  it('连接立即重置不误判 timeout；AbortSignal 可取消挂起请求', async () => {
    const reset = await mock((req) => {
      req.socket.destroy();
    });
    const r1 = await request({
      url: new URL(`${reset.baseUrl}/x`),
      method: 'GET',
      headers: {},
      timeoutMs: 3000,
    });
    expect(r1.status).toBeNull();
    expect(r1.timedOut).toBe(false);

    const hang = await mock(() => {
      /* 不响应 */
    });
    const ac = new AbortController();
    const p = request({
      url: new URL(`${hang.baseUrl}/x`),
      method: 'GET',
      headers: {},
      timeoutMs: 10000,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 100);
    const r2 = await p;
    expect(r2.aborted).toBe(true);
  });
});

describe('store 审计修复', () => {
  it('配置文件 600 权限；损坏文件隔离保留而非静默覆盖', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'api-check-audit-'));
    dirs.push(dir);
    const s = new Store(dir);
    await s.init();
    await s.saveConfig();
    const mode = (await stat(join(dir, 'channels-config.json'))).mode & 0o777;
    expect(mode).toBe(0o600);

    await writeFile(join(dir, 'channels-config.json'), '{broken', 'utf8');
    const s2 = new Store(dir);
    await s2.init();
    expect(s2.getConfig().channels).toEqual([]);
    const names = await readdir(dir);
    expect(names.some((n) => n.includes('.corrupt-'))).toBe(true);
  });

  it('testDefaults 全入口钳制', () => {
    expect(clampTestDefaults({ intervalMs: -5, timeoutMs: 0, repeat: 9999 })).toEqual({
      intervalMs: 0,
      timeoutMs: 1000,
      repeat: 1,
    });
    expect(clampTestDefaults({ intervalMs: 99999999, timeoutMs: 99999999, repeat: 3 })).toEqual({
      intervalMs: 600000,
      timeoutMs: 600000,
      repeat: 3,
    });
  });
});

describe('归一化与 snippet', () => {
  it('重复渠道/key/model id 去重，concurrency 钳制，baseUrl 净化', () => {
    const out = normalizeChannels([
      {
        id: 'c1',
        name: 'a',
        baseUrl: 'https://user:pass@example.com/v1?x=1#frag',
        keys: [
          { id: 'k1', label: 'main', key: 'sk-1', concurrency: 999 },
          { id: 'k1', label: 'main', key: 'sk-2', concurrency: 1 },
        ],
        models: [{ id: 'm1' }, { id: 'm1' }],
      },
      { id: 'c1', name: 'b', baseUrl: 'https://example.com/v1', keys: [], models: [] },
    ]);
    expect(out[0]!.baseUrl).toBe('https://example.com/v1');
    expect(out[0]!.keys).toHaveLength(1);
    expect((out[0]!.keys as { concurrency: number }[])[0]!.concurrency).toBe(16);
    expect(out[0]!.models).toHaveLength(1);
    expect(out[1]!.id).not.toBe('c1');
  });

  it('snippet 抹掉回显的密钥', () => {
    const body = 'error: Bearer sk-secret-1234567890 rejected, key=sk-secret-1234567890';
    const out = snippet(body, ['sk-secret-1234567890']);
    expect(out).not.toContain('sk-secret');
    expect(out).toContain('[redacted]');
  });
});

describe('会话鉴权与路由校验', () => {
  async function setupApp(password = 'pw-test') {
    const dir = await mkdtemp(join(tmpdir(), 'api-check-audit-'));
    dirs.push(dir);
    const store = new Store(dir);
    await store.init();
    const now = new Date().toISOString();
    store.getConfig().channels.push({
      id: 'c1',
      name: 'mock',
      baseUrl: 'http://127.0.0.1:9/v1',
      insecure: false,
      enabled: true,
      createdAt: now,
      keys: [{ id: 'k1', label: 'key1', key: 'sk-test-1234567890', enabled: true, concurrency: 1, createdAt: now }],
      models: [{ id: 'm1', selected: true, source: 'catalog' }],
    });
    await store.saveConfig();
    const app = express();
    app.use('/api', createRouter(store, password));
    app.use(errorHandler);
    const server = app.listen(0);
    servers.push(server);
    await new Promise<void>((r) => server.on('listening', r));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    return { store, base: `http://127.0.0.1:${port}/api` };
  }

  it('登录下发 HttpOnly Cookie；Cookie 写请求需自定义头防 CSRF', async () => {
    const { base } = await setupApp();
    expect((await fetch(`${base}/channels`)).status).toBe(401);
    const login = await fetch(`${base}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'pw-test' }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    const pair = cookie.split(';')[0]!;
    expect((await fetch(`${base}/channels`, { headers: { Cookie: pair } })).status).toBe(200);
    const csrf = await fetch(`${base}/channels/c1/models`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: pair },
      body: JSON.stringify({ selected: [] }),
    });
    expect(csrf.status).toBe(403);
    const ok = await fetch(`${base}/channels/c1/models`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: pair, 'X-Api-Check': '1' },
      body: JSON.stringify({ selected: [] }),
    });
    expect(ok.status).toBe(200);
  });

  it('重复 key id/label 拒绝；未知 API JSON 404；畸形 JSON 400；备份导出 no-store', async () => {
    const { base } = await setupApp('');
    const dup = await fetch(`${base}/channels/c1/keys`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        keys: [
          { id: 'k1', label: 'a', enabled: true, concurrency: 1 },
          { id: 'k1', label: 'b', enabled: true, concurrency: 1 },
        ],
      }),
    });
    expect(dup.status).toBe(400);

    const nf = await fetch(`${base}/nope`);
    expect(nf.status).toBe(404);
    expect(nf.headers.get('content-type')).toContain('application/json');

    const bad = await fetch(`${base}/channels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad',
    });
    expect(bad.status).toBe(400);

    const exp = await fetch(`${base}/backup/export`);
    expect(exp.headers.get('cache-control')).toBe('no-store');
  });

  it('备份导入极端 testDefaults 被钳制', async () => {
    const { base, store } = await setupApp('');
    const res = await fetch(`${base}/backup/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: {
          channels: [
            {
              name: 'x',
              baseUrl: 'https://example.com/v1',
              keys: [{ label: 'k', key: 'sk-x-1234567890', enabled: true }],
              models: [{ id: 'm1', selected: true }],
            },
          ],
          testDefaults: { intervalMs: -5, timeoutMs: -100, repeat: 9999 },
        },
      }),
    });
    expect(res.status).toBe(200);
    expect(store.getConfig().testDefaults).toEqual({ intervalMs: 0, timeoutMs: 1000, repeat: 1 });
  });
});
