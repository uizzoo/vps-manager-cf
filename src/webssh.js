// WebSSH 长连接：Durable Object 持有 ssh2 PTY，浏览器经 WebSocket 双向转发。
// 架构思路参考 cmliu/CF-Workers-WebSSH（DO + WebSocket + xterm.js），代码为本项目独立实现，未复制其源码。
// 凭据只在 Worker 内部（D1 -> 入口 -> DO 内部头）流转，永不下发浏览器。
import { openClient } from "./ssh.js";

export const MAX_COLS = 500;
export const MAX_ROWS = 200;
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_SESSION_MS = 4 * 60 * 60 * 1000;

export function clampSize(cols, rows) {
  const c = Math.floor(Number(cols));
  const r = Math.floor(Number(rows));
  return {
    cols: Number.isFinite(c) ? Math.min(MAX_COLS, Math.max(2, c)) : 80,
    rows: Number.isFinite(r) ? Math.min(MAX_ROWS, Math.max(2, r)) : 24
  };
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

export function decodeVpsHeader(value) {
  if (!value) return null;
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const row = JSON.parse(new TextDecoder().decode(bytes));
    if (!row || !row.host) return null;
    return row;
  } catch {
    return null;
  }
}

export function encodeVpsHeader(row) {
  const bytes = new TextEncoder().encode(JSON.stringify(row));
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
    this.decoder = new TextDecoder();
    this.lastActivity = Date.now();
    this.startedAt = Date.now();
    this.closed = false;
  }

  send(obj) {
    try { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); } catch {}
  }

  touch() { this.lastActivity = Date.now(); }

  cleanup(reason) {
    if (this.closed) return;
    this.closed = true;
    try { if (this.stream) this.stream.close(); } catch {}
    try { if (this.client) this.client.end(); } catch {}
    try { if (this.ws && this.ws.readyState === 1) this.ws.close(1000, reason || "closed"); } catch {}
    this.stream = null;
    this.client = null;
    this.ws = null;
  }

  async alarm() {
    const now = Date.now();
    if (now - this.lastActivity > IDLE_TIMEOUT_MS || now - this.startedAt > MAX_SESSION_MS) {
      this.send({ type: "status", state: "closed", message: "会话超时已断开" });
      this.cleanup("timeout");
      return;
    }
    await this.state.storage.setAlarm(now + 60000);
  }

  async fetch(request) {
    if (request.headers.get("upgrade") !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const row = decodeVpsHeader(request.headers.get("x-vpsm-vps"));
    if (!row) return new Response("missing vps", { status: 400 });
    const url = new URL(request.url);
    const size = clampSize(url.searchParams.get("cols"), url.searchParams.get("rows"));

    const pair = new WebSocketPair();
    const clientWs = pair[0];
    const serverWs = pair[1];
    serverWs.accept();
    this.ws = serverWs;
    this.startedAt = Date.now();
    this.touch();
    await this.state.storage.setAlarm(Date.now() + 60000);

    serverWs.addEventListener("message", (event) => {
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
    serverWs.addEventListener("close", () => this.cleanup("ws closed"));
    serverWs.addEventListener("error", () => this.cleanup("ws error"));

    this.send({ type: "status", state: "connecting", message: "正在建立 SSH 连接…" });
    (async () => {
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
          this.stream = stream;
          this.send({ type: "status", state: "connected", message: "已连接" });
          stream.on("data", (chunk) => {
            this.touch();
            const text = this.decoder.decode(chunk, { stream: true });
            if (text) this.send({ type: "output", data: text });
          });
          if (stream.stderr) stream.stderr.on("data", (chunk) => {
            const text = this.decoder.decode(chunk, { stream: true });
            if (text) this.send({ type: "output", data: text });
          });
          stream.on("close", (code) => {
            this.send({ type: "exit", code: typeof code === "number" ? code : null });
            this.cleanup("shell closed");
          });
        });
      } catch (error) {
        this.send({ type: "status", state: "error", message: "连接失败：" + String((error && error.message) || error) });
        this.cleanup("connect error");
      }
    })();

    return new Response(null, { status: 101, webSocket: clientWs });
  }
}
