import "./shim.js";
import { SCHEMA, createStore } from "./db.js";
import { routeApi, settleDeployment } from "./api.js";
import { pushAll } from "./sync.js";
import { ensureAuth, verifyPassword, createSession, readSession, parseCookies, sessionCookie, SESSION_TTL } from "./auth.js";
import { SshSession, encodeVpsHeader } from "./webssh.js";

export { SshSession };

let schemaReady = null;
function ensureSchema(DB) {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const statement of SCHEMA) await DB.prepare(statement).run();
      // 旧版只执行过 0001 迁移时，CREATE TABLE IF NOT EXISTS 不会补新列。
      // 启动时幂等补列，兼容已执行 0002 的数据库。
      try {
        await DB.prepare("ALTER TABLE vps ADD COLUMN deploy_options TEXT NOT NULL DEFAULT ''").run();
      } catch (error) {
        const message = String((error && error.message) || error);
        if (!/duplicate column|already exists/i.test(message)) throw error;
      }
    })().catch((error) => {
      // 失败的 Promise 不能一直缓存，否则后面每个请求都会直接失败，直到 isolate 被回收。
      schemaReady = null;
      throw error;
    });
  }
  return schemaReady;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
}

async function readBody(request) {
  const text = await request.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export default {
  async scheduled(event, env, ctx) {
    await ensureSchema(env.DB);
    const store = createStore(env.DB);
    // 没人轮询的部署也在这里收尾，状态不会永远停在「部署中」。
    for (const dep of await store.listRunningDeployments()) {
      try {
        await settleDeployment(store, dep);
      } catch {
        // 连不上就留给下一轮。
      }
    }
    const settings = await store.publicSettings();
    if (!settings.sync.autoSync || !settings.substore.backend) return;
    const intervalMs = Math.max(60000, Number(settings.sync.intervalMs) || 300000);
    const lastAttempt = Date.parse(await store.getSetting("sync.lastAttemptAt") || "") || 0;
    if (lastAttempt && Date.now() - lastAttempt < intervalMs) return;
    await store.setSetting("sync.lastAttemptAt", new Date().toISOString());
    try {
      await pushAll(store);
    } catch (error) {
      await store.logEvent("substore", "定时推送失败：" + error.message, null);
    }
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    await ensureSchema(env.DB);
    const store = createStore(env.DB);
    const method = request.method || "GET";
    const path = url.pathname.replace(/\/+$/, "");

    if (path === "/api/login" && method === "POST") {
      try {
        const body = await readBody(request);
        const ip = request.headers.get("cf-connecting-ip") || "local";
        const check = await verifyPassword(env, store, body.password, ip);
        if (!check.ok) return json({ ok: false, error: check.error }, 401);
        const session = await createSession(store, check.config);
        const response = json({ ok: true, expiresAt: session.expiresAt });
        response.headers.append("set-cookie", sessionCookie(session.token, Math.floor(SESSION_TTL / 1000)));
        await store.logEvent("auth", "登录成功（" + ip + "）", null);
        return response;
      } catch (error) {
        return json({ ok: false, error: "登录失败：" + String((error && error.message) || error) }, 500);
      }
    }

    if (path === "/api/logout" && method === "POST") {
      const cookies = parseCookies(request);
      if (cookies.vpsm) await store.dropSession(cookies.vpsm);
      const response = json({ ok: true });
      response.headers.append("set-cookie", sessionCookie("", 0));
      return response;
    }

    const cookies = parseCookies(request);
    // 每个请求都同步一次主密码状态：VPSM_PASSWORD 改了/删了，旧会话立刻失效，不等下次登录。
    const authConfig = await ensureAuth(env, store);
    const session = await readSession(store, cookies.vpsm, authConfig);

    if (path === "/api/session" && method === "GET") {
      return json({ ok: true, authenticated: Boolean(session), expiresAt: session ? session.expiresAt : "", configured: Boolean(authConfig) });
    }

    if (!session) return json({ ok: false, error: "需要登录。" }, 401);

    const wsMatch = path.match(/^\/api\/vps\/(\d+)\/terminal\/ws$/);
    if (wsMatch && method === "GET") {
      if (request.headers.get("upgrade") !== "websocket") return json({ ok: false, error: "需要 WebSocket。" }, 426);
      const origin = request.headers.get("origin");
      if (origin) {
        try { if (new URL(origin).host !== url.host) return json({ ok: false, error: "跨站请求已拒绝。" }, 403); }
        catch { return json({ ok: false, error: "跨站请求已拒绝。" }, 403); }
      }
      if (!env.SSH_SESSIONS) return json({ ok: false, error: "未配置 SSH_SESSIONS Durable Object 绑定。" }, 500);
      const row = await store.getVpsRow(Number(wsMatch[1]));
      if (!row) return json({ ok: false, error: "VPS 不存在。" }, 404);
      const stub = env.SSH_SESSIONS.get(env.SSH_SESSIONS.idFromName("vps-" + row.id + "-" + crypto.randomUUID()));
      // 入站 Request 的 headers 不可变，要删 cookie 并注入内部凭据头只能构造新 Request；
      // 以原 request 为底构造，保留 method/url/upgrade 等属性，只替换 headers。
      const headers = new Headers(request.headers);
      headers.delete("cookie");
      headers.set("x-vpsm-vps", encodeVpsHeader(row));
      await store.logEvent("ssh", "WebSSH 连接：" + row.host, row.id);
      return stub.fetch(new Request(request, { headers }));
    }

    return await routeApi(request, env, ctx, store, session);
  }
};
