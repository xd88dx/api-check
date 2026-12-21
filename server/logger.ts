// 轻量 logger：console + 文件双输出。
// 文件走异步流（不阻塞请求/任务循环），目录跟随 DATA_DIR，
// 启动时超过 5MB 轮转一份 .1，避免日志无限增长。
import { createWriteStream, mkdirSync, renameSync, statSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';

const MAX_LOG_BYTES = 5 * 1024 * 1024;
let stream: WriteStream | null = null;
let streamFailed = false;
let logDir = join(process.env.DATA_DIR || 'data', 'logs');
let bytesSinceCheck = 0;

/** 由入口注入实际 DATA_DIR，避免与 Store 数据目录不一致 */
export function initLogger(dataDir: string): void {
  logDir = join(dataDir, 'logs');
}

function logStream(): WriteStream | null {
  if (stream || streamFailed) return stream;
  try {
    const dir = logDir;
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'start.log');
    try {
      if (statSync(file).size > MAX_LOG_BYTES) renameSync(file, `${file}.1`);
    } catch {
      // 文件不存在则跳过轮转
    }
    stream = createWriteStream(file, { flags: 'a' });
    stream.on('error', () => {
      streamFailed = true;
      stream = null;
    });
  } catch {
    streamFailed = true;
  }
  return stream;
}

type Level = 'info' | 'warn' | 'error';

function rotateIfNeeded(): void {
  try {
    const file = join(logDir, 'start.log');
    if (statSync(file).size <= MAX_LOG_BYTES) return;
    stream?.end();
    stream = null;
    renameSync(file, `${file}.1`);
  } catch {
    // 文件不存在/轮转失败不影响运行
  }
}

function write(level: Level, message: string, meta?: unknown): void {
  let metaStr = '';
  if (meta !== undefined) {
    if (meta instanceof Error) {
      metaStr = ' ' + (meta.stack ?? meta.message);
    } else {
      try {
        metaStr = ' ' + JSON.stringify(meta);
      } catch {
        metaStr = ' [unserializable meta]';
      }
    }
  }
  const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${message}${metaStr}`;
  // eslint-disable-next-line no-console
  console.log(line);
  const out = logStream();
  if (out) {
    // 背压时丢文件日志（console 仍有），不让慢磁盘在内存里排队
    if (out.writableLength < 1024 * 1024) out.write(line + '\n');
    bytesSinceCheck += line.length + 1;
    if (bytesSinceCheck > 1024 * 1024) {
      bytesSinceCheck = 0;
      rotateIfNeeded();
    }
  }
}

export const logger = {
  info: (msg: string, meta?: unknown) => write('info', msg, meta),
  warn: (msg: string, meta?: unknown) => write('warn', msg, meta),
  error: (msg: string, meta?: unknown) => write('error', msg, meta),
};
