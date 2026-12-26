// WebSSH 长连接：Durable Object 持有 ssh2 PTY，浏览器经 WebSocket 双向转发。
// 架构思路参考 cmliu/CF-Workers-WebSSH（DO + WebSocket + xterm.js），代码为本项目独立实现，未复制其源码。
// 凭据只在 Worker 内部（D1 -> 入口 -> DO 内部头）流转，永不下发浏览器。
import { openClient } from "./ssh.js";

export const MAX_COLS = 500;
export const MAX_ROWS = 200;
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_SESSION_MS = 4 * 60 * 60 * 1000;
const ALARM_INTERVAL_MS = 60000;

export function clampSize(cols, rows) {
  // 缺参时 searchParams.get 返回 null，Number(null)===0 会把终端压成 2x2，必须先判空。
  const parse = (value, fallback, max) => {
    if (value == null || value === "" || typeof value === "boolean") return fallback;
    const n = Math.floor(Number(value));
    return Number.isFinite(n) ? Math.min(max, Math.max(2, n)) : fallback;
  };
  return { cols: parse(cols, 80, MAX_COLS), rows: parse(rows, 24, MAX_ROWS) };
}

export function parseClientMessage(raw) {
  let msg;
  try { msg = JSON.parse(String(raw)); } catch { return null; }
  if (!msg || typeof msg !== "object") return null;
  if (msg.type === "input" && typeof msg.data === "string") {
    return { type: "input", data: msg.data.slice(0, 65536) };
  }
  if (msg.type === "resize") return { type: "resize", ...clampSize(msg.cols, msg.rows) };
  if (msg.type === "ping") return { type: "ping" };
  return null;
}

// 内部头只带建 SSH 连接必需的字段：整行 D1 记录含 deploy_options（Argo token、节点密码等）
// 与 notes/ports，不该跟着进 DO。encode 时就瘦身，调用方传整行也不会漏。
const VPS_HEADER_FIELDS = ["id", "host", "ssh_port", "ssh_user", "auth_kind", "password", "private_key", "host_fingerprint"];

export function slimVpsRow(row) {
  const out = {};
  for (const field of VPS_HEADER_FIELDS) {
    if (row && row[field] !== undefined) out[field] = row[field];
  }
  return out;
}

export function decodeVpsHeader(value) {
  if (!value) return null;
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const row = JSON.parse(new TextDecoder().decode(bytes));
    if (!row || !row.host) return null;
    return slimVpsRow(row);
  } catch {
    return null;
  }
}

export function encodeVpsHeader(row) {
  const bytes = new TextEncoder().encode(JSON.stringify(slimVpsRow(row)));
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export class SshSession {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.ws = null;
    this.client = null;
    this.stream = null;
    this.stdoutDecoder = new TextDecoder();
    this.stderrDecoder = new TextDecoder();
    this.lastActivity = Date.now();
    this.startedAt = Date.now();
    this.closed = false;
  }

  send(obj) {
    try { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); } catch {}
  }

  touch() { this.lastActivity = Date.now(); }

  deleteAlarm() {
    try {
      const pending = this.state && this.state.storage && this.state.storage.deleteAlarm
        ? this.state.storage.deleteAlarm()
        : null;
      if (pending && pending.catch) {
        const guarded = pending.catch(() => {});
        if (this.state.waitUntil) this.state.waitUntil(guarded);
      }
    } catch {}
  }

  cleanup(reason) {
    if (this.closed) return;
    this.closed = true;
    // 会话已结束就删 alarm，否则 DO 会被每分钟唤醒直到空闲超时，白白计费。
    this.deleteAlarm();
    try { if (this.stream) this.stream.close(); } catch {}
    try { if (this.client) this.client.end(); } catch {}
    try { if (this.ws && this.ws.readyState === 1) this.ws.close(1000, reason || "closed"); } catch {}
    this.stream = null;
    this.client = null;
    this.ws = null;
  }

  async alarm() {
    if (this.closed) {
      // 已清理的会话不再续 alarm（cleanup 删 alarm 失败时的兜底）。
      try { await this.state.storage.deleteAlarm(); } catch {}
      return;
    }
    const now = Date.now();
    if (now - this.lastActivity > IDLE_TIMEOUT_MS || now - this.startedAt > MAX_SESSION_MS) {
      this.send({ type: "status", state: "closed", message: "会话超时已断开" });
      this.cleanup("timeout");
      return;
    }
    await this.state.storage.setAlarm(now + ALARM_INTERVAL_MS);
  }

  async fetch(request) {
    if (request.headers.get("upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const row = decodeVpsHeader(request.headers.get("x-vpsm-vps"));
    if (!row) return new Response("missing vps", { status: 400 });
    const url = new URL(request.url);
    const size = clampSize(url.searchParams.get("cols"), url.searchParams.get("rows"));

    // 同一 DO 实例被复用时先收掉上一条会话，别让 closed 状态毒化新连接。
    if (this.ws || this.client || this.stream) {
      this.cleanup("replaced");
      // 等旧 alarm 删除落定再设新 alarm，避免异步删除把新 alarm 一并删掉。
      try { await this.state.storage.deleteAlarm(); } catch {}
    }
    this.closed = false;
    this.stdoutDecoder = new TextDecoder();
    this.stderrDecoder = new TextDecoder();

    const pair = new WebSocketPair();
    const clientWs = pair[0];
    const serverWs = pair[1];
    serverWs.accept();
    this.ws = serverWs;
    this.startedAt = Date.now();
    this.touch();
    await this.state.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);

    serverWs.addEventListener("message", (event) => {
      if (this.ws !== serverWs) return;
      const msg = parseClientMessage(event.data);
      if (!msg) return;
      if (msg.type === "ping") { this.send({ type: "pong" }); return; }
      this.touch();
      if (msg.type === "input" && this.stream) {
        try { this.stream.write(msg.data); } catch {}
      } else if (msg.type === "resize" && this.stream) {
        try { this.stream.setWindow(msg.rows, msg.cols, 0, 0); } catch {}
      }
    });
    serverWs.addEventListener("close", () => { if (this.ws === serverWs) this.cleanup("ws closed"); });
    serverWs.addEventListener("error", () => { if (this.ws === serverWs) this.cleanup("ws error"); });

    this.send({ type: "status", state: "connecting", message: "正在建立 SSH 连接…" });
    const setup = (async () => {
      try {
        const client = await openClient(row);
        if (this.closed) { try { client.end(); } catch {} return; }
        this.client = client;
        client.on("error", (error) => {
          this.send({ type: "status", state: "error", message: "SSH 错误：" + String((error && error.message) || error) });
          this.cleanup("ssh error");
        });
        client.on("close", () => {
          this.send({ type: "status", state: "closed", message: "SSH 连接已关闭" });
          this.cleanup("ssh closed");
        });
        client.shell({ term: "xterm-256color", cols: size.cols, rows: size.rows }, (error, stream) => {
          if (error) {
            this.send({ type: "status", state: "error", message: "打开 PTY 失败：" + error.message });
            this.cleanup("shell error");
            return;
          }
          if (this.closed) { try { stream.close(); } catch {} try { client.end(); } catch {} return; }
          this.stream = stream;
          this.send({ type: "status", state: "connected", message: "已连接" });
          // stdout/stderr 各用一个流式解码器，共用会把两路的半截多字节字符拼坏。
          stream.on("data", (chunk) => {
            this.touch();
            const text = this.stdoutDecoder.decode(chunk, { stream: true });
            if (text) this.send({ type: "output", data: text });
          });
          if (stream.stderr) stream.stderr.on("data", (chunk) => {
            const text = this.stderrDecoder.decode(chunk, { stream: true });
            if (text) this.send({ type: "output", data: text });
          });
          stream.on("close", (code) => {
            // flush 两个解码器里剩下的半截字符，别在 exit 前丢尾巴。
            const tail = this.stdoutDecoder.decode() + this.stderrDecoder.decode();
            if (tail) this.send({ type: "output", data: tail });
            this.send({ type: "exit", code: typeof code === "number" ? code : null });
            this.cleanup("shell closed");
          });
        });
      } catch (error) {
        this.send({ type: "status", state: "error", message: "连接失败：" + String((error && error.message) || error) });
        this.cleanup("connect error");
      }
    })();
    // 响应返回后异步建 SSH 必须登记 waitUntil，否则运行时可能在握手完成前回收。
    if (this.state.waitUntil) this.state.waitUntil(setup);

    return new Response(null, { status: 101, webSocket: clientWs });
  }
}
