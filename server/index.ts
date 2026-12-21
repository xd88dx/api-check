import express from 'express';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { Store } from './store.js';
import { createRouter, errorHandler } from './routes.js';
import { compress } from './compress.js';
import { startAutoSync, stopAutoSync } from './gistsync.js';
import { logger } from './logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || '';

async function main() {
  const store = new Store(process.env.DATA_DIR || 'data');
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
  // M8 §15.1：PANEL_PASSWORD 非空时拦截 /api/*（/api/login 放行）；静态资源与登录框放行
  app.use('/api', createRouter(store, PANEL_PASSWORD));
  app.use(errorHandler);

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
        maxAge: '1y',
        immutable: true,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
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

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => {
    logger.info(`api-check listening on http://localhost:${port}`);
    // M8 §15.1：未设密码时提示裸奔风险（本地默认可选）
    if (!PANEL_PASSWORD) {
      logger.warn('PANEL_PASSWORD is not set, the panel is exposed without authentication');
    }
  });
  // M8 §15.2：Gist 自动同步定时检查（每 5 分钟）
  startAutoSync(store);
  const shutdown = () => {
    stopAutoSync();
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
