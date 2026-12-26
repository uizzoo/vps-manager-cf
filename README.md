# vps-manager（Cloudflare Worker 版）

和旧版 Node 版是同一套东西：粘贴识别 VPS → 网页里 SSH 上去装 sbm/fscarmen → 读回节点 → 推到 Sub-Store。
区别只有「跑在哪」：这里是 **Worker + D1 + Durable Objects（WebSSH）+ 静态资源**，不用 Containers，也不用长期在线的 VPS 面板。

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
migrations/0001_init.sql
scripts/patch-ssh2.mjs
wrangler.toml
```

## 部署步骤

```bash
cd vps-manager-cf

# 1) 建 D1（记下返回的 database_id 填回 wrangler.toml）
NODE_OPTIONS=--dns-result-order=ipv4first CLOUDFLARE_API_TOKEN=<token> \
  npx wrangler d1 create vps-manager

# 2) 建表
NODE_OPTIONS=--dns-result-order=ipv4first CLOUDFLARE_API_TOKEN=<token> \
  npx wrangler d1 migrations apply vps-manager --remote

# 3) 主密码（登录用）
NODE_OPTIONS=--dns-result-order=ipv4first CLOUDFLARE_API_TOKEN=<token> \
  npx wrangler secret put VPSM_PASSWORD --name vps-manager

# 4) 部署（会自动 patch ssh2 再打包）
NODE_OPTIONS=--dns-result-order=ipv4first CLOUDFLARE_API_TOKEN=<token> \
  npm run deploy
```

部署后地址是 `https://vps-manager.<你的 workers.dev 子域>.workers.dev`。

## 本地开发

```bash
cd vps-manager-cf
printf 'VPSM_PASSWORD=change-me\n' > .dev.vars
npm run dev        # http://127.0.0.1:8788 ，D1 走本地 sqlite
```

## 已经验证过的（2026-12-16，本机 wrangler dev + 本地 sshd）

- `wrangler deploy --dry-run` 打包成功：805 KiB（gzip 148 KiB），无 `.node` loader 报错；
- `/api/session` 未登录、`/api/state` 401、登录后 200；
- `/api/vps/1/test` 返回 `CONNECTED / Linux ... / curl-ok / tar-ok`；
- `/api/vps/1/exec` 返回命令输出与退出码；
- `/api/vps/1/deploy` 点火后台脚本，`/api/deployments/1/log` 拿到 curl 失败日志与退出码 35，状态自动置 failed；
- 构造一个退出码 0 的部署记录后轮询：日志增量正确、状态转 `ok`、自动同步出 2 个节点；
- 静态资源 `/`、`/app.js`、SPA 深路由回落都正常。

## 限制

- 只能用 AES-CTR：老服务器如果关掉了 ctr 会连不上（现代 OpenSSH 默认都开）；
- Worker CPU 默认 30 秒/请求：单次 SSH 命令别跑太久（一次性命令限制 120 秒，轮询本身很快）；
- WebSSH 需要 Durable Objects 绑定（部署自动迁移）；xterm.js 走 CDN，离线/被墙时退到备用终端；
- 密码/私钥明文存 D1（和 Node 版一样，属于自用面板），要更稳可以后续加 KMS 或改存 Workers Secrets；
- 定时任务只做「把已存节点推到 Sub-Store」，不会主动连 VPS 拉新链接（cron 每 10 分钟一次，可在 wrangler.toml 调整）。

## 2026-12-17 的四项修复

1. **TCP 端口里冒出 UDP 端口**：`src/api.js` 写回 `ports_tcp/ports_udp` 时按 `item.network` 分组，但协议定义里只有 `kind` 字段（network 恒为 undefined）⇒ 所有端口都被算进 TCP。现改为 `splitAssignedPorts()`（`src/deploy.mjs`）按 `kind` 拆分；前端回填顺序也改成「先用户上次手填的，再上次实际分配到的」，TCP/UDP 各取各的。
2. **Argo 并入协议列表**：部署页协议 chips 末尾多一个「Argo 隧道」，选中才显示 Argo 配置卡（模式 / token / 域名 / 传输），不选就整块隐藏，下发 `argoMode: "none"`。
3. **执行日志框不再塌成一条线**：固定最小高度 190px，未部署时显示空态说明（连接 → 下载脚本 → 装依赖 → 建节点 → 上报 Sub-Store）；右上状态标签「等待开始 → 输出中（实时）→ 部署完成 / 部署失败」。
4. **命令页可以直接连 SSH**：新增「连接 SSH」按钮，连上后提示符变成 `user@host:cwd $`，支持回车执行、上下键翻历史、清屏；每条命令自动带 `cd <上次目录>` 并回读 `$PWD`，目录能一路跟着走（内部标记 `__VPSM_PWD__` 在渲染前剥掉，不会显示）。

回归测试：`npm test` 10 条（新增端口分组与 UI 结构断言）；另有 happy-dom 运行时脚本验证端口回填、Argo 卡显隐、下发参数与命令页会话逻辑。

## 2026-12-17 手机端适配

按手机（≤820px）重排了界面，桌面布局不变：

- 顶栏：不换行、可横向滑动，窄屏隐藏副标题；≤420px 隐藏左侧品牌字，把宽度留给「同步全部 / 设置 / 退出」。
- 主区域：侧栏变成横向滑动的 VPS 卡片条（每张约 210px），内容区单列；`grid-2 / grid-3` 在手机上一律单列。
- 标签栏：横向滑动不换行，并在内容区滚动时吸顶，长页面里随时能切页。
- 输入框统一 16px，避免 iOS 聚焦自动放大；按钮最小 38px（小按钮 32px）、chip 36px，命令页输入框 34px，单手好点。
- 弹窗变成底部弹层（宽 100%、最高 92dvh、圆角在上），按钮可换行，底部留 `env(safe-area-inset-bottom)`。
- 高度用 `100dvh` 兜底（`100vh` 在前），移动浏览器地址栏收起/展开时不会出现半截滚动；顶栏留 `env(safe-area-inset-top)` 刘海位。
- 日志/代码块最高 45dvh 内部滚动，长 URI 自动换行（`.pre` 本来就是 `pre-wrap + break-all`）。
- 关掉了 `-webkit-text-size-adjust`，防止横竖屏切换时字被放大。

验证方式（无头 Chromium 159，真实 DOM 度量，不是目测）：390×844 / 360×740 / 320×640 三档，逐个标签页（部署 / 节点 / 文件 / 命令 / 信息）加设置弹窗，断言 `document.scrollWidth == innerWidth`（无横向溢出）、没有元素右边界越界、没有文本被裁切、没有小于 30px 的点按目标；另外用 1440 / 1200 / 1024 / 900 / 820 / 768 / 430 回归桌面与平板（1440 仍是 300px 侧栏 + 内容区，≤820 才变单列）。

## 2026-12-18 手机端重做（App 化）

上一版只是把桌面布局压成单列，手机上看还是「缩小版网页」。这一版按手机重做：

- 标签栏改成**固定在底部的五项导航**（部署 / 节点 / 文件 / 命令 / 信息）。每项带 20px 图标，图标用 `mask-image` 内嵌 SVG、颜色走 `currentColor`：未选中是灰字，选中时图标变强调色、文字变白并加一层胶囊底。导航整体 65px 高，内容区因此底部留 96px，滚到底也不会被压住。
- 侧栏变成顶部的**横向 VPS 卡带**：卡片 184–192px、`scroll-snap` 吸附、隐藏滚动条；选中卡片用强调色描边加光晕，状态点仍在名字左边。
- 卡片圆角 14px、内边距 14px；卡片标题 12.5px muted，前面加一条 3px 强调色竖线；表单字段 44px 高、16px 字，`grid-2 / grid-3` 一律单列。
- 内容表头（VPS 名 + 测试连接 / 重新同步）在手机上改成「标题独占一行、两个按钮等宽并排」，不再出现按钮一上一下的错位。
- 弹窗变**底部抽屉**：18px 上圆角 + 顶部把手条，最高 88dvh，操作按钮等宽排布，底部留 `env(safe-area-inset-bottom)`。
- 提示（toast）浮在底部导航之上（88px），不会盖住导航；`.pre` / 日志框最高 46–50dvh 内部滚动。
- 桌面端完全不受影响：>820px 仍是 300px 侧栏 + 顶部标签栏，也没有图标（`@media (max-width: 820px)` 之外的规则一行没动）。

验证（无头 Chromium 159 + CDP 真实 DOM 度量，不是目测）：

- 390×844 / 360×740 / 320×640 三档：底部导航 `position: fixed` 且底边正好贴 `innerHeight`（无缝隙）、5 个标签各 52px 高、内容滚到底时最后一张卡片距导航 41–42px、`document.scrollWidth == innerWidth`、0 个越界元素、0 个小于 32px 的点按目标。
- 逐个标签页（部署 / 节点 / 文件 / 命令 / 信息）+ 设置抽屉 + 登录页截图存档。
- 桌面回归 1440 / 1024 / 900 / 830 / 821：侧栏仍是 300 / 240px、标签栏仍 `position: static`、`::before` 图标 `content` 为 `none`（不渲染）。
- `npm test` 19/19（其中 tests/mobile.test.mjs 9 条按新设计重写）。

## 端口范围写法

部署页的 TCP / UDP 端口输入支持单端口、逗号/空格分隔和范围写法，例如：

- `443,2053,8443`
- `10000-10010`（展开为 10000 到 10010）
- `10000-10003, 20000`

范围按协议顺序分配；单个范围一次最多展开 4096 个端口，非法范围会提示错误。TCP 和 UDP 仍分别使用各自的端口池。

## 许可证

GPL-3.0，见 LICENSE。sbm 默认安装源为 GitHub uizzoo/singbox-manager（raw main），dl.hand.cc.cd 仅作下载失败回退。
