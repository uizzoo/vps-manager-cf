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

// 会话 token 形如 "<auth 代次>.<随机>"，代次取当前 auth.config 的 salt（salt 本身不是秘密）。
// 轮换主密码会换 salt，于是轮换前签发、或与轮换竞态中签发的旧会话即使躲过了 clearSessions，
// 在 readSession 时也会因代次不符被拒；旧版无代次前缀的 token 同样被拒（升级后需重新登录）。
export function authGeneration(config) {
  return config && config.salt ? String(config.salt) : "";
}

// ensureAuth 在每个请求上都会跑（改/删 VPSM_PASSWORD 要立刻使旧会话失效，不能等下次登录）。
// PBKDF2 10 万次不便宜，所以用 isolate 内缓存记住「env 密码摘要 + config 指纹」这对已验证组合；
// 任一变化（改 secret、别的 isolate 轮换了 config）都会让缓存失配并重新走完整校验。
let verifiedCache = null; // { envDigest, configKey } | { envDigest: "", configKey } 表示已为该 config 清过会话

async function envDigest(password) {
  if (!password) return "";
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(password)));
}

function configKey(config) {
  return [config.salt || "", config.hash || "", config.iterations || ITERATIONS].join(":");
}

export async function ensureAuth(env, store) {
  const stored = await store.getSetting("auth.config");
  const password = String((env && env.VPSM_PASSWORD) || "").trim();
  if (stored) {
    let config;
    try { config = JSON.parse(stored); } catch { config = null; }
    if (!config || !config.salt || !config.hash) {
      // 配置损坏：当作未设置（fail-closed），有 env 密码时下面会重建。
      if (!password) return null;
    } else if (!password) {
      // VPSM_PASSWORD 被删除：旧密码与旧会话一律失效，直到重新设置 secret。
      // config 保留：恢复同一密码时可直接登录，恢复不同密码时走轮换。
      const key = configKey(config);
      if (!verifiedCache || verifiedCache.envDigest !== "" || verifiedCache.configKey !== key) {
        if (store.clearSessions) await store.clearSessions();
        verifiedCache = { envDigest: "", configKey: key };
      }
      return null;
    } else {
      const digest = await envDigest(password);
      const key = configKey(config);
      if (verifiedCache && verifiedCache.envDigest === digest && verifiedCache.configKey === key) return config;
      if (equalHex(await derive(password, config.salt, config.iterations || ITERATIONS), config.hash)) {
        verifiedCache = { envDigest: digest, configKey: key };
        return config;
      }
      // VPSM_PASSWORD 变更即轮换主密码并使旧会话失效。并发轮换时后写者胜出，
      // 落败代次签发的会话会被 readSession 的代次校验拒绝，不会漏放。
      const salt = randomHex(16);
      const next = { salt, hash: await derive(password, salt, ITERATIONS), iterations: ITERATIONS };
      await store.setSetting("auth.config", JSON.stringify(next));
      if (store.clearSessions) await store.clearSessions();
      verifiedCache = { envDigest: digest, configKey: configKey(next) };
      return next;
    }
  }
  if (!password) return null;
  const salt = randomHex(16);
  const hash = await derive(password, salt, ITERATIONS);
  const config = { salt, hash, iterations: ITERATIONS };
  await store.setSetting("auth.config", JSON.stringify(config));
  verifiedCache = { envDigest: await envDigest(password), configKey: configKey(config) };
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
  return { ok: true, config };
}

export async function createSession(store, config) {
  const generation = authGeneration(config);
  const token = (generation ? generation + "." : "") + randomHex(24);
  const now = Date.now();
  await store.setSession(token, new Date(now).toISOString(), new Date(now + SESSION_TTL_MS).toISOString());
  return { token, expiresAt: new Date(now + SESSION_TTL_MS).toISOString() };
}

export function parseCookies(request) {
  const header = request.headers.get("cookie") || "";
  const out = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) {
      try { out[key] = decodeURIComponent(value); } catch { out[key] = value; }
    }
  }
  return out;
}

export function sessionCookie(token, maxAgeSeconds) {
  return "vpsm=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAgeSeconds + (maxAgeSeconds > 0 ? "; Secure" : "");
}

// config 为 ensureAuth 的结果：为 null（未设置/已删除主密码）时任何会话都不认。
export async function readSession(store, token, config) {
  if (!token || !config) return null;
  const generation = authGeneration(config);
  const dot = String(token).indexOf(".");
  if (!generation || dot < 0 || !equalHex(String(token).slice(0, dot), generation)) return null;
  const row = await store.getSession(token);
  if (!row) return null;
  if (Date.parse(row.expires_at) < Date.now()) {
    await store.dropSession(token);
    return null;
  }
  return { token, expiresAt: row.expires_at };
}

export const SESSION_TTL = SESSION_TTL_MS;
