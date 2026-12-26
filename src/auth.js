// 认证：Workers 里没有 scrypt，用 WebCrypto 的 PBKDF2-SHA256；会话仍是随机 token + D1 表。
const ITERATIONS = 100000; // Workers 的 WebCrypto 对 PBKDF2 上限就是 10 万次
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_FAILS = 8;
const WINDOW_MS = 5 * 60 * 1000;

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return toHex(buf.buffer);
}

export async function derive(password, saltHex, iterations) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(password)), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: fromHex(saltHex), iterations: iterations || ITERATIONS, hash: "SHA-256" }, key, 256);
  return toHex(bits);
}

function equalHex(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

export async function ensureAuth(env, store) {
  const stored = await store.getSetting("auth.config");
  const password = String(env.VPSM_PASSWORD || "").trim();
  if (stored) {
    const config = JSON.parse(stored);
    // VPSM_PASSWORD 变更即轮换主密码并使旧会话失效，否则改 secret 不生效。
    if (password && !equalHex(await derive(password, config.salt, config.iterations || ITERATIONS), config.hash)) {
      const salt = randomHex(16);
      const next = { salt, hash: await derive(password, salt, ITERATIONS), iterations: ITERATIONS };
      await store.setSetting("auth.config", JSON.stringify(next));
      if (store.clearSessions) await store.clearSessions();
      return next;
    }
    return config;
  }
  if (!password) return null;
  const salt = randomHex(16);
  const hash = await derive(password, salt, ITERATIONS);
  const config = { salt, hash, iterations: ITERATIONS };
  await store.setSetting("auth.config", JSON.stringify(config));
  return config;
}

export async function verifyPassword(env, store, candidate, ip) {
  const config = await ensureAuth(env, store);
  if (!config) return { ok: false, error: "还没有设置主密码：给 Worker 配置 VPSM_PASSWORD 环境变量/secret 后再登录。" };
  const key = String(ip || "unknown");
  const fails = await store.bumpAttempt(key, WINDOW_MS);
  if (fails > MAX_FAILS) return { ok: false, error: "密码错误次数过多，请 5 分钟后再试。" };
  const hash = await derive(String(candidate || ""), config.salt, config.iterations || ITERATIONS);
  if (!equalHex(hash, config.hash)) return { ok: false, error: "密码不正确。" };
  await store.resetAttempts(key);
  return { ok: true };
}

export async function createSession(store) {
  const token = randomHex(24);
  const now = Date.now();
  await store_setSession(store, token, now, now + SESSION_TTL_MS);
  return { token, expiresAt: new Date(now + SESSION_TTL_MS).toISOString() };
}

async function store_setSession(store, token, createdAt, expiresAt) {
  await store.setSession(token, new Date(createdAt).toISOString(), new Date(expiresAt).toISOString());
}

export function parseCookies(request) {
  const header = request.headers.get("cookie") || "";
  const out = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

export function sessionCookie(token, maxAgeSeconds) {
  return "vpsm=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAgeSeconds + (maxAgeSeconds > 0 ? "; Secure" : "");
}

export async function readSession(store, token) {
  if (!token) return null;
  const row = await store.getSession(token);
  if (!row) return null;
  if (Date.parse(row.expires_at) < Date.now()) {
    await store.dropSession(token);
    return null;
  }
  return { token, expiresAt: row.expires_at };
}

export const SESSION_TTL = SESSION_TTL_MS;
