# api-check

上游渠道可用性管理面板。管理多个 LLM API 渠道（Base URL + 密钥），自动探测协议端点（OpenAI / Responses / Anthropic / Gemini）、拉取模型目录、执行「密钥×模型」实测矩阵，结果持久化并可导出。

纯测试与管理面板，不含转发网关：不做请求转发、路由分组、余额记账、多用户。

变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 技术栈

- Node ≥ 20 + TypeScript（strict）+ pnpm
- 后端：Express 5 + zod + 自写 logger + 原子落盘 store
- 前端：React 19 + Vite + react-i18next（中英双语，原生 CSS，深/浅色主题跟随系统可手动切换）
- 测试：vitest

## 快速开始

```bash
pnpm install
pnpm build     # tsc 编译 server（不含测试代码）+ vite 构建 web
pnpm start     # 单进程托管 API + web/dist，默认 http://127.0.0.1:3000
```

Windows 下也可直接双击 `start.bat`（内部执行 install + build + start，尊重 `PORT` 环境变量）。

开发模式（双进程）：

```bash
pnpm dev                    # 后端 tsx watch，默认 127.0.0.1:3000
pnpm --filter web dev       # 前端 Vite dev（5173），/api 代理到后端
# 后端改端口时：VITE_API_PROXY_TARGET=http://localhost:3199 pnpm --filter web dev
```

校验：`pnpm test`（vitest）、`pnpm typecheck`、`pnpm i18n:audit`（i18n 孤儿键/裸文案审计，孤儿键计入失败）。

## Docker 部署

```bash
docker compose up -d --build
# 或拉取 CI 发布的镜像：ghcr.io/xd88dx/api-check:latest
```

- compose 默认把端口绑在 `127.0.0.1:${PROXY_PORT:-3000}`；需要局域网/公网访问时设 `BIND_ADDR=0.0.0.0`，并**务必**设置 `PANEL_PASSWORD`。
- 数据卷 `./data` 挂到容器 `/app/data`；容器以非 root 用户运行，入口脚本会把数据目录属主交给 `node` 用户。
- 健康检查走 `GET /healthz`，端口跟随 `PORT` 环境变量。
- 国内构建加速：`docker build --build-arg NPM_REGISTRY=https://registry.npmmirror.com -t api-check .`

## 环境变量

| 变量 | 说明 |
|---|---|
| `PORT` | 监听端口，默认 3000 |
| `HOST` | 监听地址，默认 `127.0.0.1`（只绑回环）；容器内为 `0.0.0.0`。改成非回环时务必设密码 |
| `PANEL_PASSWORD` | 面板鉴权密码。不设则 `/api/*` 无鉴权（仅建议回环使用）。登录后下发 HttpOnly 会话 Cookie（7 天）；API 客户端也可用 `x-auth: <密码>` 头。登录失败有速率限制 |
| `DATA_DIR` | 数据目录，默认 `data/`（日志跟随该目录） |
| `GIST_ENC_KEY` | 启用 Gist 同步必填，base64 编码的 32 字节密钥（`openssl rand -base64 32` 生成）。所有部署节点必须一致；缺失或格式错误时同步直接失败，**不会明文上传** |
| `GIST_API_BASE` | GitHub API 地址，默认 `https://api.github.com`；自建 GitHub Enterprise 或测试时改 |
| `PROXY_PORT` / `BIND_ADDR` | 仅 compose：宿主机端口（默认 3000）与绑定地址（默认 `127.0.0.1`） |

## 数据目录（`data/`）

运行时自动创建（目录 700、配置文件 600），已 gitignore，**含真实 key，切勿入库或外传**：

| 文件 | 内容 |
|---|---|
| `channels-config.json` | 配置态：渠道（name/baseUrl/insecure/enabled）、密钥（label/**key 明文**/enabled/concurrency/learnedIntervalMs 自适应限速间隔）、模型勾选集、测试默认值、Gist 配置（**含 GitHub Token 明文**） |
| `channels-state.json` | 状态态：各协议探测结果、目录拉取时间、矩阵结果（逐格分类/耗时/HTTP 状态）、任务快照 |
| `logs/start.log` | 运行日志，5MB 轮转（保留 `.1`），目录跟随 `DATA_DIR` |

- 配置态与状态态二分：删渠道时两者同步清理；重启进程后全量恢复。配置文件损坏时原文件会被隔离为 `*.corrupt-<时间戳>` 并以默认配置启动，不会静默覆盖原件。
- 列表接口只回摘要（计数/状态概览），编辑页按渠道拉详情；API 与静态资源 gzip 压缩，哈希静态资产长缓存、列表 ETag 校验。
- 矩阵按密钥并行：每个密钥的「并发」决定该列同时在飞的请求数，不同密钥互不阻塞；「间隔」是同一密钥相邻请求启动时刻的最小间隔（防单 key 限流），响应慢时请求仍可重叠。全局在飞请求有上限，单请求有静默超时 + 总截止时间，慢滴上游不会永久占用任务。结果逐格增量上屏，落盘合并写、任务结束强制刷盘。
- 限流友好（不增加请求数）：目录、探测、矩阵共用按「上游+密钥」共享的限速器，跨任务/跨渠道记账，探测四协议串行排队不再并行突发；撞 429 时读 Retry-After 暂停整队、窗口恢复后自动续跑（至多 2 轮），间隔自动拉长并存回密钥、连续成功再缓慢缩回；探测默认只测首个候选模型不换候选多发，目录遇 429 不换协议重试。主协议探测刚测过的模型矩阵直接复用；矩阵「模型有效期」可跳过期内已通过的模型，「多密钥测试」默认不勾、只测第一把启用的密钥。
- **key 明文出口只有两处**：单密钥明文接口（编辑页点眼睛/复制时调用）与「导出备份」文件（包含全部渠道 key 明文，导出前有确认，请按密钥文件保管）。其余出口（列表/详情 API、日志、前端展示、矩阵结果导出）均经 `mask()` 处理或不含 key；矩阵导出列以密钥备注 label 呈现。Gist 出口为 AES-256-GCM 密文（密钥来自 `GIST_ENC_KEY`）；兼容读取旧明文 Gist，同步时自动重新加密上传。
- 备份即备份这两个 JSON；迁移 = 拷走整个 `data/` 目录。注意 `channels-config.json` 同时含 key 与 Gist Token 明文。

## 任务与状态语义

- 探测/目录/矩阵同一渠道互斥，有后台任务运行中再发起返回 409；每个面板都有停止按钮，只停当前渠道的任务（在飞请求会被中止）。
- 停用渠道不能启动探测/目录/矩阵；无启用密钥时不会回退使用已禁用密钥。
- 矩阵启动条件：至少一个协议探测为「可用」，或模型目录非空（此时主协议兜底 OpenAI）。Gemini 主协议时矩阵逐模型调用 `generateContent` 实测，不只是列模型。
- 任务运行中不能删除该渠道；导入备份/Gist 拉取在有任务运行时会被拒绝，避免旧任务写进新配置。
- 进程重启会中断所有后台任务并把运行快照折算为 stopped，已完成格保留，重跑即可。

## 常见排查

- **端口被占用**：启动报 `EADDRINUSE` 时改用其他端口：`PORT=3199 pnpm start`（或 Windows `set PORT=3199`）。
- **探测全部失败**：先检查 Base URL 协议形态——OpenAI 兼容地址需**已含 `/v1`**（如 `https://api.example.com/v1`），Anthropic/Gemini 地址结尾的 `/v1` 会被自动剥去再拼 `/v1/messages`、`/v1beta/models`；尾部多余 `/`、userinfo、query、fragment 会被净化。协议探测行会展示每协议实际尝试的完整 URL，对照上游文档核对。
- **矩阵被拒**：看提示区分「先探测/拉目录」「渠道已停用」「已有任务运行中」。
- **上游每分钟限额（如 5~10 次/分钟）**：把矩阵「间隔」设为 6000~12000ms，或保持默认让限速器撞一次 429 后自动学会放慢；测全部模型的总时长下限 = 模型数 ÷ 每分钟限额，无法绕过，可设「模型有效期」跳过近期已通过的模型只测变化部分。
- **登录后仍 401**：确认浏览器允许同站 Cookie；反代部署时确保 `Host`/协议头正确，Cookie 为 SameSite=Strict。

## 目录结构

```
server/   后端（入口 server/index.ts，静态托管 web/dist；ratelimit.ts 为共享限速器）
web/      前端（Vite + React + react-i18next）
scripts/  i18n_audit.mjs 审计脚本
data/     运行数据（gitignore，含真实 key）
```
