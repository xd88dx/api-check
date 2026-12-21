// 轻量 logger：console + 文件双输出。
// 文件走异步流（不阻塞请求/任务循环），目录跟随 DATA_DIR，
// 启动时超过 5MB 轮转一份 .1，避免日志无限增长。
import { createWriteStream, mkdirSync, renameSync, statSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';

const MAX_LOG_BYTES = 5 * 1024 * 1024;
let stream: WriteStream | null = null;
let streamFailed = false;

function logStream(): WriteStream | null {
  if (stream || streamFailed) return stream;
  try {
    const dir = join(process.env.DATA_DIR || 'data', 'logs');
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

function write(level: Level, message: string, meta?: unknown): void {
  let metaStr = '';
  if (meta !== undefined) {
    try {
      metaStr = ' ' + JSON.stringify(meta);
    } catch {
      metaStr = ' [unserializable meta]';
    }
  }
  const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${message}${metaStr}`;
  // eslint-disable-next-line no-console
  console.log(line);
  logStream()?.write(line + '\n');
}

export const logger = {
  info: (msg: string, meta?: unknown) => write('info', msg, meta),
  warn: (msg: string, meta?: unknown) => write('warn', msg, meta),
  error: (msg: string, meta?: unknown) => write('error', msg, meta),
};
