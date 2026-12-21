import express from 'express';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { Store } from './store.js';
import { createRouter, errorHandler } from './routes.js';
import { compress } from './compress.js';
import { startAutoSync, stopAutoSync } from './gistsync.js';
import { stopAllTasks } from './tasks.js';
import { initLogger, logger } from './logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || '';

async function main() {
  const dataDir = process.env.DATA_DIR || 'data';
  initLogger(dataDir);
  const store = new Store(dataDir);
  await store.init();
  logger.info('store restored', { channels: store.getConfig().channels.length });

  // 进程重启 = 后台任务全部中断：把 running 快照折算为 stopped（D6）
  let folded = false;
  for (const st of Object.values(store.getState().channels)) {
    if (st.task?.running) {
      st.task.running = false;
      st.task.stopped = true;
      folded = true;
    }
  }
  if (folded) await store.saveState();

  const app = express();
  app.disable('x-powered-by');
  app.use(compress);
  app.use((_req, res, next) => {
    // 面板全部资源同源；React 内联 style 需要 style-src unsafe-inline
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
    );
    next();
  });
  app.get('/healthz', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true });
  });
  // PANEL_PASSWORD 非空时拦截 /api/*（login/logout 放行）；静态资源与登录框放行
  app.use('/api', createRouter(store, PANEL_PASSWORD));

  // 静态托管 web/dist:本地构建在 server/dist,镜像内被扁平化到 /app/dist,两种层级都探测
  const webDist =
    [resolve(__dirname, '..', '..', 'web', 'dist'), resolve(__dirname, '..', 'web', 'dist')].find(
      existsSync,
    ) ?? resolve(__dirname, '..', '..', 'web', 'dist');
  if (existsSync(webDist)) {
    // Vite 产物文件名带内容哈希，可长缓存 immutable；index.html 必须每次 revalidate，
    // 否则发版后浏览器拿旧入口引用已删除的旧资产。
    app.use(
      express.static(webDist, {
        setHeaders: (res, filePath) => {
          // 只有 Vite 哈希资产（assets/ 下）可长缓存；index.html、theme-init.js
          // 等非哈希文件必须 revalidate，否则发版改不动
          if (/[/\\]assets[/\\]/.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      }),
    );
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      res.sendFile(resolve(webDist, 'index.html'));
    });
  } else {
    logger.warn('web/dist not found, skipping static hosting');
  }

  app.use(errorHandler);

  const portRaw = Number(process.env.PORT ?? 3000);
  const port = Number.isInteger(portRaw) && portRaw >= 1 && portRaw <= 65535 ? portRaw : 3000;
  if (port !== portRaw) logger.warn(`invalid PORT=${process.env.PORT}, falling back to 3000`);
  // 默认只绑回环；容器/反代部署显式设 HOST=0.0.0.0
  const host = process.env.HOST || '127.0.0.1';
  const server = app.listen(port, host, () => {
    logger.info(`api-check listening on http://${host}:${port}`);
    if (!PANEL_PASSWORD) {
      logger.warn(
        host === '127.0.0.1'
          ? 'PANEL_PASSWORD is not set (loopback only)'
          : 'PANEL_PASSWORD is not set and HOST is not loopback: panel is exposed without authentication',
      );
    }
  });
  server.on('error', (e) => {
    logger.error('listen failed', e);
    process.exit(1);
  });
  // M8 §15.2：Gist 自动同步定时检查（每 5 分钟）
  startAutoSync(store);
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopAutoSync();
    stopAllTasks();
    server.close();
    // 落盘是合并写的：退出前等最后一批写完，避免丢最近的结果/配置
    void store.flush().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  logger.error('fatal', e);
  process.exit(1);
});
