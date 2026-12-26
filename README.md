# vps-manager-cf（vm）

和旧版 Node 版是同一套东西：粘贴识别 VPS → 网页里 SSH 上去装 sbm/fscarmen → 读回节点 → 推到 Sub-Store。
区别只有「跑在哪」：这里是 **Worker + D1 + Durable Objects（WebSSH）+ 静态资源**，不用 Containers，也不用长期在线的 VPS 面板。

sbm 部署一次只用一个内核，按勾选协议自动选择（部署页会显示）：sing-box 能装优先 sing-box（无 XHTTP）；含 XHTTP 且其余协议 xray 支持时选 xray；XHTTP 混 anytls/snell/ws 时选 mihomo。部署会清掉另外两套内核的旧节点。

## 截图

> 截图为演示数据（example 域名），非真实服务器。

![VPS 列表与部署](docs/screenshots/deploy.png)

![WebSSH 长连接终端](docs/screenshots/terminal.png)

<img src="docs/screenshots/deploy-mobile.png" alt="部署页（手机端）" width="360">

## 为什么 Worker 能 SSH（实测结论）

- workerd 提供 `cloudflare:sockets` 的 TCP 客户端（`node:net` 只有客户端 Socket），所以能连任意 22 端口；
- `ssh2` 在 Workers 里能跑，但必须走纯 JS 实现：**加密算法限定 AES-CTR**（`aes128-ctr` / `aes256-ctr`）。默认算法会失败（GCM 报 `No auth tag provided`，chacha20-poly1305 报 Unsupported algorithm）；
- 需要给 ssh2 打两个补丁去掉 `.node` 原生模块，并在入口第一行 shim 掉 `__dirname`（详见 `scripts/patch-ssh2.mjs` 与 `src/shim.js`，`npm run dev` / `npm run deploy` 会自动执行）；
- 实测：Worker 里对本地 sshd 执行 `echo HELLO; id -un; uname -s` 返回 `HELLO / vpsmtest / Linux`，退出码 0。

## WebSSH 长连接终端

「终端」标签页是真 PTY 长连接（架构思路参考 [cmliu/CF-Workers-WebSSH](https://github.com/cmliu/CF-Workers-WebSSH) 的 Durable Object + WebSocket + xterm.js 方案，代码为本项目独立实现，未复制其源码）：

1. 浏览器连 `GET /api/vps/:id/terminal/ws`，入口先验登录会话与同源，再把请求转给 Durable Object（`SSH_SESSIONS`，每条连接一个实例）；
2. DO 用 D1 里的凭据（密码/私钥、主机指纹校验、AES-CTR 限定同前）建 ssh2 连接并打开 PTY shell，凭据不下发浏览器；
3. 浏览器用 xterm.js（jsDelivr CDN + SRI 校验，加载失败自动退到备用 textarea 终端）渲染，输入/输出/resize 经 WebSocket 双向转发，25 秒 ping 保活，SSH 层 keepalive 10 秒；
4. 空闲 30 分钟或单会话 4 小时自动断开。部署/文件等一次性操作仍走短连接，不受影响。

部署时 `wrangler deploy` 会按 `wrangler.toml` 的 `[[migrations]]` 自动创建 DO 类，无需手动建。注意：免费版 Workers 的 Durable Objects 需 SQLite 存储类（已配 `new_sqlite_classes`）；若账号不支持 DO，终端页会报错，其余功能正常。

成本与断开说明：终端连着期间 DO 实例保持活跃，会按 Durable Objects 的时长/请求计费（免费额度内一般够自用，但别把终端长期挂着不用，空闲 30 分钟会自动断）。Worker 重新部署、DO 实例被 Cloudflare 重启/迁移时，正在用的终端会直接断开，刷新页面重新连接即可，远端 shell 里的进程也会随 SSH 断开而结束（长任务请用 `tmux`/`screen`/`nohup`）。主机指纹可填 OpenSSH 显示的 `SHA256:<base64>`，也可填 64 位 hex，两种格式都会校验。

## 目录

```text
src/index.js      Worker 入口：/api/login、/api/session、会话校验、静态资源
src/api.js        路由（与 Node 版路径一致，前端不用改）
src/ssh.js        ssh2 封装：exec / 读写远端文件 / 列目录 / 后台点火 / 轮询日志
src/webssh.js     WebSSH：Durable Object 持有 PTY，WebSocket 转发输入/输出/resize
src/db.js         D1 存储（vps / deployments / nodes / settings / sessions / events）
src/auth.js       PBKDF2-SHA256 密码 + 随机 token 会话
src/sync.js       取节点链接 → 落库 → 推 Sub-Store
src/deploy.mjs    部署计划（从 Node 版原样复制，纯 JS）
src/parser.mjs    粘贴文本解析（原样复制）
src/substore.mjs  Sub-Store 客户端（fetch 实现）
web/              前端（终端页为 xterm.js WebSSH）
migrations/0001_init.sql / 0002_deploy_options.sql
scripts/patch-ssh2.mjs
wrangler.toml
```

## 手动部署到 Cloudflare（控制台教程）

> 先说清：vm **不能**像单文件 Worker 那样把 `src/index.js` 粘贴到控制台就完事。它有 `ssh2` 依赖（部署前要打补丁）、`web/` 静态资源、D1 数据库和 Durable Object，必须打包部署。下面是「控制台建资源 + 连接 GitHub 仓库部署」的手动流程，不需要在自己电脑装 Node；最后也给了本地 wrangler 方式。

### 准备

- 一个 Cloudflare 账号；
- 本仓库已推到你的 GitHub（Fork 或自己的仓库均可）；
- 可选：一个已接入同一 CF 账号的域名（绑自定义域用；没有就用 `*.workers.dev`）。

### 第 1 步：在控制台创建 D1 数据库

1. 打开 [Cloudflare 控制台](https://dash.cloudflare.com/) → 左侧 **存储和数据库（Storage & Databases）→ D1 SQL 数据库**；
2. 点 **创建数据库（Create database）**，名称填 `vps-manager`，创建；
3. 进入该数据库，记下页面上的 **数据库 ID（database_id）**，下一步要用。

### 第 2 步：把 database_id 填回仓库

打开仓库根目录 `wrangler.toml`，把占位符换成上一步的 ID：

```toml
[[d1_databases]]
binding = "DB"
database_name = "vps-manager"
database_id = "把这里换成你的 D1 database_id"
```

在 GitHub 网页上直接编辑提交即可。**这一步没做，部署会失败或连不上数据库。** 其余绑定（`ASSETS` 静态资源、`SSH_SESSIONS` Durable Object、`nodejs_compat`、每 5 分钟 Cron）都已写在 `wrangler.toml` 里，部署时自动生效，不用在控制台逐个添加。

### 第 3 步：在 D1 控制台建表（执行迁移 SQL）

1. 控制台 → D1 → `vps-manager` → **控制台（Console）** 页签；
2. 打开仓库 `migrations/0001_init.sql`，把全文粘贴到查询框，执行；
3. 再打开 `migrations/0002_deploy_options.sql`，粘贴执行（只执行一次；重复执行会报 duplicate column，属正常，忽略即可）。

说明：Worker 启动时也会自动幂等建表（`ensureSchema`），手动执行是为了部署前就把表建好、方便排查；两边都做不会冲突。

### 第 4 步：创建 Worker 并连接 GitHub 仓库

1. 控制台 → **Workers 和 Pages（Workers & Pages）→ 创建（Create）→ 导入仓库 / 连接 Git（Import a repository）**，授权 GitHub 后选择本仓库；
2. 项目名填 `vps-manager`（须与 `wrangler.toml` 的 `name` 一致）；
3. 构建设置：
   - **根目录（Root directory）**：`/`（仓库根目录）；
   - **构建命令（Build command）**：`npm ci`
   - **部署命令（Deploy command）**：`npm run deploy`
   
   ⚠️ 部署命令不能用默认的 `npx wrangler deploy`：`npm run deploy` 会先执行 `scripts/patch-ssh2.mjs` 给 ssh2 打补丁再打包，跳过补丁 SSH 会直接报错。
4. 保存并部署，等构建日志出现部署成功和 `*.workers.dev` 地址。

首次部署会按 `wrangler.toml` 的 `[[migrations]]` 自动创建 Durable Object 类 `SshSession`（SQLite 存储类，免费版可用），无需手动建。

### 第 5 步：设置主密码 Secret

1. 控制台 → Workers 和 Pages → `vps-manager` → **设置（Settings）→ 变量和机密（Variables and Secrets）**；
2. 点 **添加（Add）**，类型选 **机密（Secret）**，名称填 `VPSM_PASSWORD`，值填你的登录主密码，保存部署。

以后改主密码：改这个 Secret 即可，下一次请求时旧登录会话就会自动失效，需要用新密码重新登录；删掉这个 Secret 则所有会话立刻失效且无法登录，直到重新设置。不要把主密码写进代码或 `wrangler.toml`。

### 第 6 步：核对绑定与定时任务

在 `vps-manager` 的 **设置 → 绑定（Bindings）** 里应能看到三项（部署自动写入，只需核对，不要改名）：

| 绑定名 | 类型 | 指向 |
|---|---|---|
| `DB` | D1 数据库 | `vps-manager` |
| `ASSETS` | 静态资源 | `web/` 目录 |
| `SSH_SESSIONS` | Durable Object | `SshSession` 类 |

**设置 → 触发器（Triggers）** 里应有一条 Cron `*/5 * * * *`（每 5 分钟收尾部署状态、按设置间隔推送 Sub-Store；单轮限量限时，避免 Worker 被杀）。没有就手动添加同一条。

### 第 7 步：绑定自定义域名（可选）

1. `vps-manager` → **设置 → 域和路由（Domains & Routes）→ 添加（Add）→ 自定义域（Custom domain）**；
2. 输入域名（如 `vm.example.com`，须在同一 CF 账号下），确认后 CF 自动建 DNS 记录并签证书；
3. 等状态变为有效后用该域名访问。`workers.dev` 地址也可在同一页开关。

### 第 8 步：验收

1. 打开部署地址，应看到登录页，用 `VPSM_PASSWORD` 登录；
2. 添加一台 VPS，点「测试连接」应成功；
3. 打开「终端」标签页，应能进入 WebSSH 长连接终端（能跑 `top` / `vim`，窗口缩放正常）；
4. 部署一个节点，确认能读回节点并推送 Sub-Store。

### 更新版本

把新代码推到 GitHub 仓库后，CF 会自动重新构建部署（构建/部署命令同上）。若新版带新的 `migrations/*.sql`，先按第 3 步在 D1 控制台执行新 SQL，再推送代码。

注意：升级后旧的登录会话可能失效（会话 token 格式变更时），打开页面若回到登录页，用 `VPSM_PASSWORD` 重新登录即可，数据不受影响。升级部署期间正在用的 WebSSH 终端也会断开，重连即可。

### 常见问题

| 现象 | 原因与处理 |
|---|---|
| 部署失败，提示 database_id 无效 | 第 2 步没填或填错 D1 ID |
| 登录提示还没设置主密码 | 第 5 步 Secret 没加，或名称不是 `VPSM_PASSWORD` |
| SSH 连接报错 / `.node` 相关错误 | 部署命令用了默认 wrangler，没跑 ssh2 补丁；改回 `npm run deploy` |
| 终端页报错，其余正常 | `SSH_SESSIONS` DO 绑定缺失或账号不支持 DO；核对第 6 步绑定 |
| 页面打开是空白/404 | `ASSETS` 绑定缺失，或根目录填错（应为仓库根目录） |

### 本地 wrangler 部署（可选）

```bash
cd vps-manager-cf
npm ci
npx wrangler login
npx wrangler d1 create vps-manager        # 记下 database_id 填回 wrangler.toml
npx wrangler d1 migrations apply vps-manager --remote
npx wrangler secret put VPSM_PASSWORD --name vps-manager
npm run deploy                            # 自动 patch ssh2 再打包部署
```

## 本地开发

```bash
cd vps-manager-cf
printf 'VPSM_PASSWORD=change-me\n' > .dev.vars
npm run dev        # http://127.0.0.1:8788 ，D1 走本地 sqlite
```

## 限制

- 只能用 AES-CTR：老服务器如果关掉了 ctr 会连不上（现代 OpenSSH 默认都开）；
- Worker CPU 默认 30 秒/请求：单次 SSH 命令别跑太久（一次性命令限制 120 秒，轮询本身很快）；
- WebSSH 需要 Durable Objects 绑定（部署自动迁移）；xterm.js 走 CDN，离线/被墙时退到备用终端；
- 密码/私钥明文存 D1（和 Node 版一样，属于自用面板），要更稳可以后续加 KMS 或改存 Workers Secrets；
- 定时任务只做「把已存节点推到 Sub-Store」，不会主动连 VPS 拉新链接（Cron 每 5 分钟触发，Sub-Store 推送间隔在设置里调整）。

## 端口范围写法

部署页的 TCP / UDP 端口输入支持单端口、逗号/空格分隔和范围写法，例如：

- `443,2053,8443`
- `10000-10010`（展开为 10000 到 10010）
- `10000-10003, 20000`

范围按协议顺序分配；单个范围一次最多展开 4096 个端口，非法范围会提示错误。TCP 和 UDP 仍分别使用各自的端口池。

## 许可证

GPL-3.0，见 LICENSE。sbm 默认安装源为 GitHub uizzoo/singbox-manager（raw main），dl.hand.cc.cd 仅作下载失败回退。
