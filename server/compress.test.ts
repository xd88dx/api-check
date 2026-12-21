import { describe, it, expect, afterAll } from 'vitest';
import express from 'express';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { compress } from './compress.js';

let server: ReturnType<express.Express['listen']> | null = null;
afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
});

let portPromise: Promise<number> | null = null;
function startApp(): Promise<number> {
  portPromise ??= startAppOnce();
  return portPromise;
}
async function startAppOnce(): Promise<number> {
  const app = express();
  app.use(compress);
  app.get('/big', (_req, res) => {
    res.json({ data: 'x'.repeat(5000) });
  });
  app.get('/small', (_req, res) => {
    res.json({ ok: true });
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server!.address();
  return typeof addr === 'object' && addr ? addr.port : 0;
}

function rawGet(port: number, path: string, headers: Record<string, string>) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>(
    (resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      }).on('error', reject);
    },
  );
}

describe('compress 中间件', () => {
  it('大 JSON + Accept-Encoding gzip → 压缩且可解压还原', async () => {
    const port = await startApp();
    const r = await rawGet(port, '/big', { 'accept-encoding': 'gzip' });
    expect(r.status).toBe(200);
    expect(r.headers['content-encoding']).toBe('gzip');
    expect(r.body.length).toBeLessThan(1000);
    const parsed = JSON.parse(gunzipSync(r.body).toString('utf8')) as { data: string };
    expect(parsed.data).toHaveLength(5000);
  });

  it('小响应不压缩；不声明 gzip 不压缩', async () => {
    const port = await startApp();
    const small = await rawGet(port, '/small', { 'accept-encoding': 'gzip' });
    expect(small.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(small.body.toString('utf8'))).toEqual({ ok: true });
    const plain = await rawGet(port, '/big', {});
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body.length).toBeGreaterThan(5000);
  });
});
