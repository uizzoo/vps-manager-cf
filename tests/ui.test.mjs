import test from "node:test";
import vm from "node:vm";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const app = fs.readFileSync(path.join(root, "web/app.js"), "utf8");
const apiCode = fs.readFileSync(path.join(root, "src/api.js"), "utf8");
const css = fs.readFileSync(path.join(root, "web/app.css"), "utf8");

test("部署页：Argo 是协议列表里的一个 chip，配置卡默认隐藏", () => {
  assert.ok(app.includes('data-proto="argo"'), "缺少 Argo chip");
  assert.ok(app.includes('id="argoCard"'), "缺少 Argo 配置卡");
  assert.match(app, /class="card hidden" id="argoCard"/);
  assert.ok(app.includes("classList.toggle('hidden', !argoOn)"), "Argo 卡显隐没接上");
});

test("部署页：内核按协议自动选择并显示，冲突禁用部署", () => {
  assert.ok(app.includes('id="kernelHint"'), "缺少内核提示");
  assert.ok(app.includes("按所选协议自动选择"), "缺少自动选内核说明");
  assert.ok(app.includes("没有单个内核能同时装下所选协议"), "缺少冲突提示");
  assert.ok(app.includes("btn.disabled = true"), "冲突时应禁用部署按钮");
});

test("部署页：日志框有空态占位和状态标签，不再塌成一条细线", () => {
  assert.ok(app.includes('id="deployLog"'));
  assert.ok(app.includes("log-box"), "缺少 log-box 高度类");
  assert.ok(app.includes('id="deployLogState"'));
  assert.ok(app.includes("log-empty"), "缺少空态占位");
  assert.match(css, /\.log-box \{[^}]*min-height/);
});

test("终端页：WebSSH 长连接（xterm + WebSocket + resize + ping）", () => {
  assert.ok(app.includes('id="btnConnect"'));
  assert.ok(app.includes("/terminal/ws"), "终端应走 WebSocket 接口");
  assert.ok(app.includes("loadXterm"));
  assert.ok(app.includes("sha384-"), "xterm CDN 应带 SRI");
  assert.ok(app.includes("termFallback"), "应有 xterm 加载失败的备用终端");
  assert.ok(app.includes("{ type: 'ping' }"));
  assert.ok(app.includes("{ type: 'resize'"));
});

test("端口分组按 kind 走，旧的 item.network 已清掉", () => {
  assert.ok(apiCode.includes("splitAssignedPorts("));
  assert.ok(!apiCode.includes("netOf"), "旧的 netOf 分组逻辑还在");
});

test("端口回填优先用户手填值，其次上次分配值", () => {
  assert.match(app, /savedPorts\.tcp\) && savedPorts\.tcp\.length \? savedPorts\.tcp : /);
  assert.match(app, /savedPorts\.udp\) && savedPorts\.udp\.length \? savedPorts\.udp : /);
});

test("端口输入支持单端口、逗号和范围写法", () => {
  const start = app.indexOf('const MAX_PORT_RANGE = 4096;');
  const end = app.indexOf('function pollDeployLog(');
  assert.ok(start >= 0 && end > start, '找不到端口解析函数');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(app.slice(start, end), ctx);
  assert.deepEqual([...ctx.parsePorts('10000-10003')], [10000, 10001, 10002, 10003]);
  assert.deepEqual([...ctx.parsePorts('443, 10000-10002 20000')], [443, 10000, 10001, 10002, 20000]);
  assert.deepEqual([...ctx.parsePorts('10002-10000')], []);
  assert.throws(() => ctx.parsePortsStrict('10002-10000'), /端口范围无效/);
  assert.throws(() => ctx.parsePortsStrict('1-5000'), /端口范围过大/);
});

test("部署日志轮询状态持久化在页面内存，切换标签不停止也不丢日志", () => {
  assert.ok(app.includes('deployLogs: {}'));
  assert.ok(app.includes('deployStarting: new Set()'));
  assert.equal(app.includes('stopLogPolling'), false);
  assert.match(app, /function pollDeployLog\(vpsId, id, options = \{\}\)/);
  assert.ok(app.includes("entry.status === 'sync_error'"));
  assert.ok(app.includes('state.deployLogs[vps.id]'), '启动部署时应恢复已缓存的日志');
});

test("已保存的节点密钥和 SSH 凭据不回填明文，留空沿用服务器保存值", () => {
  assert.ok(app.includes("saved.hasArgoToken ? '已保存，留空沿用'"));
  assert.ok(app.includes("saved.hasUuid ? '已保存，留空沿用'"));
  assert.ok(app.includes("saved.hasNodePassword ? '已保存，留空沿用'"));
  assert.equal(app.includes('saved.uuid)'), false, '不应把已保存 UUID 填进输入框');
  assert.equal(app.includes('saved.password)'), false, '不应把已保存密码填进输入框');
  assert.equal(app.includes('saved.argoToken)'), false, '不应把已保存 token 填进输入框');
  assert.ok(app.includes('留空保持原密码'), '编辑 VPS 时密码留空应表示不修改');
  assert.equal(apiCode.includes('password: row.password'), false, '状态接口不应返回明文 SSH 密码');
});

test("密码字段默认掩码，眼睛按钮切换显示/隐藏", () => {
  const html = fs.readFileSync(path.join(root, "web/index.html"), "utf8");
  // 共用组件：type=password + pw-toggle，带 aria 状态
  assert.match(app, /function pwInput\(attrs, wrapStyle\)/);
  assert.ok(app.includes("'<input type=\"password\" autocomplete=\"off\" '"));
  assert.ok(app.includes('class="pw-toggle" aria-label="显示密码" aria-pressed="false"'));
  assert.ok(app.includes("btn.setAttribute('aria-pressed', String(show))"));
  assert.ok(app.includes("show ? '隐藏密码' : '显示密码'"));
  assert.ok(app.includes("input.type = show ? 'text' : 'password'"));
  // SSH 密码（编辑 + 批量导入）、节点密码、Argo/Sub-Store 令牌都走组件
  for (const marker of ['pwInput(\'id="infoPassword"', "pwInput('data-field=\"password\"", 'pwInput(\'id="depPassword"', 'pwInput(\'id="depArgoToken"', 'pwInput(\'id="setToken"']) {
    assert.ok(app.includes(marker), "缺少掩码字段 " + marker);
  }
  // 不再有明文密码输入框
  assert.equal(app.includes('<input type="text" id="depPassword"'), false);
  assert.equal(app.includes('<input type="text" data-field="password"'), false);
  // 登录页同样有眼睛按钮，且 type=button 不触发提交
  assert.match(html, /<span class="pw-wrap"><input type="password" id="password"/);
  assert.match(html, /<button type="button" class="pw-toggle" aria-label="显示密码" aria-pressed="false"/);
  // 样式：按钮定位在输入框内，输入框留出右边距
  assert.match(css, /\.pw-wrap \{ position: relative; display: block; \}/);
  assert.match(css, /\.pw-wrap input \{ padding-right: 40px; \}/);
  assert.match(css, /\.pw-toggle \{[^}]*position: absolute;/);
});
