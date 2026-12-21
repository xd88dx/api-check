// 轻量 gzip 压缩中间件（无第三方依赖）：API JSON 与前端 JS/CSS/HTML 普遍可压 60%+。
// 边界：gzip;q=0 不压、Range/206 不压、已编码不压、缓冲上限 2MB（超限直通流式）、
// Vary 追加不覆盖、ETag 保持原值（保证 If-None-Match 校验能命中 304）。
import { gzip } from 'node:zlib';
import type { NextFunction, Request, Response } from 'express';

const MIN_BYTES = 1024;
const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const COMPRESSIBLE = /^(text\/|application\/(json|javascript|xml)|image\/svg)/;

function acceptsGzip(header: string): boolean {
  return header.split(',').some((part) => {
    const [name, ...params] = part.trim().split(';');
    if (name.trim().toLowerCase() !== 'gzip') return false;
    const q = params
      .map((p) => p.trim())
      .find((p) => p.toLowerCase().startsWith('q='));
    return !q || Number(q.slice(2)) > 0;
  });
}

function chunkToBuffer(chunk: unknown, encoding?: unknown): Buffer | null {
  if (chunk === null || chunk === undefined) return null;
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  if (typeof chunk === 'string') {
    return Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8');
  }
  return Buffer.from(String(chunk));
}

export function compress(req: Request, res: Response, next: NextFunction): void {
  const accept = String(req.headers['accept-encoding'] ?? '');
  if (req.method === 'HEAD' || req.headers.range || !acceptsGzip(accept)) {
    next();
    return;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  let passthrough = false;
  let ended = false;
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);

  const flushPassthrough = () => {
    passthrough = true;
    for (const c of chunks) origWrite(c);
    chunks.length = 0;
  };

  res.write = ((chunk: unknown, ...rest: unknown[]) => {
    const cb = rest.find((a) => typeof a === 'function') as (() => void) | undefined;
    if (passthrough) {
      return origWrite(chunk as never, ...(rest as never[]));
    }
    const buf = chunkToBuffer(chunk, rest[0]);
    if (buf) {
      chunks.push(buf);
      total += buf.length;
      if (total > MAX_BUFFER_BYTES) {
        // 超限不再缓冲：已缓冲部分与后续数据原样流式发出
        flushPassthrough();
        cb?.();
        return true;
      }
    }
    cb?.();
    return true;
  }) as typeof res.write;

  res.end = ((chunk?: unknown, ...rest: unknown[]) => {
    if (ended) return res;
    ended = true;
    const cb = [chunk, ...rest].find((a) => typeof a === 'function') as
      | (() => void)
      | undefined;
    if (passthrough) {
      return chunk && typeof chunk !== 'function'
        ? origEnd(chunk as never, ...(rest as never[]))
        : origEnd(cb);
    }
    if (chunk && typeof chunk !== 'function') {
      const buf = chunkToBuffer(chunk, rest[0]);
      if (buf) {
        chunks.push(buf);
        total += buf.length;
      }
    }
    const body = Buffer.concat(chunks, total);
    const type = String(res.getHeader('content-type') ?? '');
    const compressible =
      total >= MIN_BYTES &&
      total <= MAX_BUFFER_BYTES &&
      !res.getHeader('content-encoding') &&
      !res.getHeader('content-range') &&
      res.statusCode !== 204 &&
      res.statusCode !== 206 &&
      res.statusCode !== 304 &&
      COMPRESSIBLE.test(type);
    if (!compressible) {
      if (body.length) origWrite(body);
      return origEnd(cb);
    }
    gzip(body, (err, gz) => {
      if (res.destroyed || res.writableEnded) return;
      if (err || gz.length >= body.length) {
        if (!res.headersSent) origWrite(body);
        origEnd(cb);
        return;
      }
      if (!res.headersSent) {
        res.setHeader('Content-Encoding', 'gzip');
        const vary = String(res.getHeader('vary') ?? '');
        if (!/accept-encoding/i.test(vary)) {
          res.setHeader('Vary', vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding');
        }
        res.removeHeader('Content-Length');
      }
      origWrite(gz);
      origEnd(cb);
    });
    return res;
  }) as typeof res.end;

  next();
}
