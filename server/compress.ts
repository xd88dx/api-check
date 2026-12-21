// 轻量 gzip 压缩中间件（无第三方依赖）：API JSON 与前端 JS/CSS/HTML 普遍可压 60%+，
// 面板部署在远端/隧道后时首屏与列表刷新明显更快。小响应、已编码、不可压类型直通。
import { gzip } from 'node:zlib';
import type { NextFunction, Request, Response } from 'express';

const MIN_BYTES = 1024;
const COMPRESSIBLE = /^(text\/|application\/(json|javascript|xml)|image\/svg)/;

export function compress(req: Request, res: Response, next: NextFunction): void {
  const accept = String(req.headers['accept-encoding'] ?? '');
  if (req.method === 'HEAD' || !/\bgzip\b/.test(accept)) {
    next();
    return;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);

  // 收集响应体，end 时决定压不压；面板响应都是整包 JSON/静态文件，缓冲无副作用
  res.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      chunks.push(buf);
      total += buf.length;
    }
    const cb = rest.find((a) => typeof a === 'function') as (() => void) | undefined;
    cb?.();
    return true;
  }) as typeof res.write;

  res.end = ((chunk?: unknown, ...rest: unknown[]) => {
    if (chunk && typeof chunk !== 'function') {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      chunks.push(buf);
      total += buf.length;
    }
    const cb = [chunk, ...rest].find((a) => typeof a === 'function') as
      | (() => void)
      | undefined;
    const body = Buffer.concat(chunks, total);
    const type = String(res.getHeader('content-type') ?? '');
    const alreadyEncoded = res.getHeader('content-encoding');
    const compressible =
      total >= MIN_BYTES &&
      !alreadyEncoded &&
      res.statusCode !== 204 &&
      res.statusCode !== 304 &&
      COMPRESSIBLE.test(type);
    if (!compressible) {
      if (body.length) origWrite(body);
      return origEnd(cb);
    }
    gzip(body, (err, gz) => {
      if (err || gz.length >= body.length) {
        origWrite(body);
        origEnd(cb);
        return;
      }
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.removeHeader('Content-Length');
      const etag = res.getHeader('etag');
      if (typeof etag === 'string' && etag.endsWith('"')) {
        res.setHeader('ETag', `${etag.slice(0, -1)}-gzip"`);
      }
      origWrite(gz);
      origEnd(cb);
    });
    return res;
  }) as typeof res.end;

  next();
}
