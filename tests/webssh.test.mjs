import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clampSize, parseClientMessage, encodeVpsHeader, decodeVpsHeader } from "../src/webssh.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test("SshSessionV2 继承 DurableObject 基类（普通 class 线上启动即 1101）", () => {
  const doSrc = fs.readFileSync(path.join(root, "src/webssh-do.js"), "utf8");
  assert.match(doSrc, /import \{ DurableObject \} from "cloudflare:workers"/);
  assert.match(doSrc, /export class SshSessionV2 extends DurableObject/);
  const indexSrc = fs.readFileSync(path.join(root, "src/index.js"), "utf8");
  assert.match(indexSrc, /import \{ SshSessionV2 \} from "\.\/webssh-do\.js"/);
});

test("clampSize 限制行列范围", () => {
  assert.deepEqual(clampSize(10000, 0), { cols: 500, rows: 2 });
  assert.deepEqual(clampSize("x", "y"), { cols: 80, rows: 24 });
  assert.deepEqual(clampSize(120, 40), { cols: 120, rows: 40 });
});

test("parseClientMessage 只接受 input/resize/ping", () => {
  assert.deepEqual(parseClientMessage('{"type":"input","data":"ls\\r"}'), { type: "input", data: "ls\r" });
  assert.deepEqual(parseClientMessage('{"type":"resize","cols":9999,"rows":40}'), { type: "resize", cols: 500, rows: 40 });
  assert.deepEqual(parseClientMessage('{"type":"ping"}'), { type: "ping" });
  assert.equal(parseClientMessage('{"type":"exec","data":"id"}'), null);
  assert.equal(parseClientMessage("not json"), null);
});

test("VPS 内部头编解码（凭据只在 Worker 内部）", () => {
  const row = { id: 1, host: "1.2.3.4", password: "secret", host_fingerprint: "abc" };
  assert.deepEqual(decodeVpsHeader(encodeVpsHeader(row)), row);
  assert.equal(decodeVpsHeader(""), null);
  assert.equal(decodeVpsHeader("%%%"), null);
});

test("入口：WS 升级前先验会话与同源，DO 绑定已配置", () => {
  const index = fs.readFileSync(path.join(root, "src/index.js"), "utf8");
  const sessionCheck = index.indexOf('if (!session) return json({ ok: false, error: "需要登录。" }, 401);');
  const wsRoute = index.indexOf("/terminal\\/ws");
  assert.ok(sessionCheck >= 0 && wsRoute > sessionCheck, "WS 路由必须在会话校验之后");
  assert.ok(index.includes('headers.delete("cookie")'));
  const toml = fs.readFileSync(path.join(root, "wrangler.toml"), "utf8");
  assert.ok(toml.includes('name = "SSH_SESSIONS"'));
  assert.ok(toml.includes("new_sqlite_classes"));
});
