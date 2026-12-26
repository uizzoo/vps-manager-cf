import test from "node:test";
import assert from "node:assert/strict";
import { normalizeFingerprint, fingerprintMatches, connectionOptions, normalizeRemotePath, isProtectedRemovePath, removeRemote } from "../src/ssh.js";
import { ensureAuth, verifyPassword, createSession, readSession } from "../src/auth.js";
import { clampSize, encodeVpsHeader, decodeVpsHeader, SshSession } from "../src/webssh.js";

/* ---------- host_fingerprint：hex 与 OpenSSH base64 互认 ---------- */

const FP_BYTES = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const FP_HEX = FP_BYTES.toString("hex");
const FP_B64 = FP_BYTES.toString("base64"); // 带 "=" 填充
const FP_B64_NOPAD = FP_B64.replace(/=+$/, "");

test("fingerprint 归一化：hex / SHA256:base64 / 冒号 hex 都转成同一 hex", () => {
  assert.equal(normalizeFingerprint(FP_HEX), FP_HEX);
  assert.equal(normalizeFingerprint(FP_HEX.toUpperCase()), FP_HEX);
  assert.equal(normalizeFingerprint("SHA256:" + FP_B64), FP_HEX);
  assert.equal(normalizeFingerprint("SHA256:" + FP_B64_NOPAD), FP_HEX);
  assert.equal(normalizeFingerprint(FP_B64_NOPAD), FP_HEX);
  assert.equal(normalizeFingerprint(FP_HEX.replace(/(..)/g, "$1:").replace(/:$/, "")), FP_HEX);
  assert.equal(normalizeFingerprint(""), "");
  assert.equal(normalizeFingerprint("not-a-fingerprint"), "");
  assert.equal(normalizeFingerprint("abcd"), "");
});

test("fingerprintMatches：用户填 OpenSSH base64、ssh2 回调给 hex 时能对上", () => {
  assert.equal(fingerprintMatches("SHA256:" + FP_B64_NOPAD, FP_HEX), true);
  assert.equal(fingerprintMatches(FP_HEX, "SHA256:" + FP_B64), true);
  assert.equal(fingerprintMatches(FP_HEX, FP_HEX), true);
  const other = Buffer.alloc(32, 9).toString("hex");
  assert.equal(fingerprintMatches("SHA256:" + FP_B64_NOPAD, other), false);
  assert.equal(fingerprintMatches("garbage", FP_HEX), false);
  assert.equal(fingerprintMatches(FP_HEX, ""), false);
});

test("connectionOptions hostVerifier 接受 base64 指纹、拒绝错误与无法识别的指纹", () => {
  const ok = connectionOptions({ host: "h", host_fingerprint: "SHA256:" + FP_B64_NOPAD });
  assert.equal(ok.hostHash, "sha256");
  assert.equal(ok.hostVerifier(FP_HEX), true);
  assert.equal(ok.hostVerifier(Buffer.alloc(32, 1).toString("hex")), false);
  const bad = connectionOptions({ host: "h", host_fingerprint: "???不是指纹???" });
  assert.equal(bad.hostVerifier(FP_HEX), false, "填了无法识别的指纹必须 fail-closed，不能放行");
  const none = connectionOptions({ host: "h" });
  assert.equal(none.hostVerifier, undefined);
});

/* ---------- auth：改/删 VPSM_PASSWORD 每请求失效、轮换竞态 ---------- */

function fakeStore() {
  const settings = new Map();
  const sessions = new Map();
  return {
    settings,
    sessions,
    async getSetting(key) { return settings.get(key) || ""; },
    async setSetting(key, value) { settings.set(key, String(value)); },
    async clearSessions() { sessions.clear(); },
    async setSession(token, createdAt, expiresAt) { sessions.set(token, { token, created_at: createdAt, expires_at: expiresAt }); },
    async getSession(token) { return sessions.get(token) || null; },
    async dropSession(token) { sessions.delete(token); },
    async bumpAttempt() { return 1; },
    async resetAttempts() {}
  };
}

test("auth：改 VPSM_PASSWORD 后下一次 ensureAuth 即轮换并使旧会话失效（不等登录）", async () => {
  const store = fakeStore();
  const env1 = { VPSM_PASSWORD: "audit-pw-one-1" };
  const check = await verifyPassword(env1, store, "audit-pw-one-1", "1.1.1.1");
  assert.equal(check.ok, true);
  const session = await createSession(store, check.config);
  assert.ok(await readSession(store, session.token, await ensureAuth(env1, store)));

  // 只改 secret、不登录：模拟任意已登录请求先跑 ensureAuth。
  const env2 = { VPSM_PASSWORD: "audit-pw-two-2" };
  const rotated = await ensureAuth(env2, store);
  assert.notEqual(rotated.salt, check.config.salt);
  assert.equal(await readSession(store, session.token, rotated), null, "旧会话必须立刻失效");
  assert.equal(store.sessions.size, 0);

  assert.equal((await verifyPassword(env2, store, "audit-pw-one-1", "1.1.1.1")).ok, false);
  const relogin = await verifyPassword(env2, store, "audit-pw-two-2", "1.1.1.1");
  assert.equal(relogin.ok, true);
  const session2 = await createSession(store, relogin.config);
  assert.ok(await readSession(store, session2.token, await ensureAuth(env2, store)));
});

test("auth：删除 VPSM_PASSWORD 后旧密码与旧会话都失效，恢复后需重新登录", async () => {
  const store = fakeStore();
  const env = { VPSM_PASSWORD: "audit-pw-del-3" };
  const check = await verifyPassword(env, store, "audit-pw-del-3", "2.2.2.2");
  const session = await createSession(store, check.config);

  assert.equal(await ensureAuth({}, store), null, "删 secret 后 ensureAuth 必须返回 null");
  assert.equal(store.sessions.size, 0, "删 secret 必须清掉现有会话");
  assert.equal(await readSession(store, session.token, null), null);
  assert.equal((await verifyPassword({}, store, "audit-pw-del-3", "2.2.2.2")).ok, false, "删 secret 后旧密码不能再登录");

  const restored = await ensureAuth(env, store);
  assert.ok(restored, "恢复同一 secret 后可重新登录");
  assert.equal(await readSession(store, session.token, restored), null, "被清掉的旧会话不能复活");
  assert.equal((await verifyPassword(env, store, "audit-pw-del-3", "2.2.2.2")).ok, true);
});

test("auth 轮换竞态：轮换后才落库的旧代次会话、旧版无代次 token 都被拒", async () => {
  const store = fakeStore();
  const env1 = { VPSM_PASSWORD: "audit-pw-race-4" };
  const old = await ensureAuth(env1, store);
  const env2 = { VPSM_PASSWORD: "audit-pw-race-5" };
  const rotated = await ensureAuth(env2, store);
  // 模拟旧 isolate 在 clearSessions 之后才把旧代次会话写进表。
  const stale = await createSession(store, old);
  assert.equal(store.sessions.has(stale.token), true);
  assert.equal(await readSession(store, stale.token, rotated), null, "代次不符必须拒绝，哪怕行还在");
  // 旧版 token（无代次前缀）升级后失效，需重新登录。
  await store.setSession("legacy-token-without-generation", new Date().toISOString(), new Date(Date.now() + 60000).toISOString());
  assert.equal(await readSession(store, "legacy-token-without-generation", rotated), null);
});

test("auth：密码未变时 ensureAuth 不轮换（缓存命中，salt 不变）", async () => {
  const store = fakeStore();
  const env = { VPSM_PASSWORD: "audit-pw-cache-6" };
  const first = await ensureAuth(env, store);
  const second = await ensureAuth(env, store);
  const third = await ensureAuth(env, store);
  assert.equal(second.salt, first.salt);
  assert.equal(third.salt, first.salt);
});

/* ---------- clampSize ---------- */

test("clampSize：null/undefined/空串回落 80x24，而不是 2x2", () => {
  assert.deepEqual(clampSize(null, null), { cols: 80, rows: 24 });
  assert.deepEqual(clampSize(undefined, undefined), { cols: 80, rows: 24 });
  assert.deepEqual(clampSize("", ""), { cols: 80, rows: 24 });
  assert.deepEqual(clampSize(null, 40), { cols: 80, rows: 40 });
  assert.deepEqual(clampSize(120, null), { cols: 120, rows: 24 });
  assert.deepEqual(clampSize(0, -5), { cols: 2, rows: 2 });
});

/* ---------- DO alarm ---------- */

function fakeDoState() {
  const calls = { setAlarm: [], deleteAlarm: 0, waitUntil: [] };
  return {
    calls,
    storage: {
      async setAlarm(at) { calls.setAlarm.push(at); },
      async deleteAlarm() { calls.deleteAlarm += 1; }
    },
    waitUntil(promise) { calls.waitUntil.push(promise); }
  };
}

test("alarm：会话已 closed 时删 alarm 且不再续期", async () => {
  const state = fakeDoState();
  const session = new SshSession(state, {});
  session.closed = true;
  await session.alarm();
  assert.equal(state.calls.setAlarm.length, 0);
  assert.equal(state.calls.deleteAlarm, 1);
});

test("alarm：cleanup 删 alarm；活跃会话续期；空闲超时断开", async () => {
  const state = fakeDoState();
  const session = new SshSession(state, {});
  await session.alarm();
  assert.equal(state.calls.setAlarm.length, 1, "活跃会话应续 alarm");
  session.cleanup("ws closed");
  assert.equal(session.closed, true);
  assert.ok(state.calls.deleteAlarm >= 1, "cleanup 必须删 alarm");
  await session.alarm();
  assert.equal(state.calls.setAlarm.length, 1, "closed 后 alarm 不得再续期");

  const state2 = fakeDoState();
  const idle = new SshSession(state2, {});
  idle.lastActivity = Date.now() - 31 * 60 * 1000;
  await idle.alarm();
  assert.equal(idle.closed, true, "空闲超时应 cleanup");
  assert.equal(state2.calls.setAlarm.length, 0);
});

/* ---------- removeRemote 路径归一化 / 内部头瘦身（顺带覆盖） ---------- */

test("removeRemote 路径归一化堵住 /etc/.、../、// 与系统子树绕过", async () => {
  assert.equal(normalizeRemotePath("/etc/."), "/etc");
  assert.equal(normalizeRemotePath("//etc//ssh/"), "/etc/ssh");
  assert.equal(normalizeRemotePath("/tmp/../etc"), "/etc");
  assert.equal(normalizeRemotePath("/root/a/../b"), "/root/b");
  assert.equal(normalizeRemotePath("relative/path"), "");
  for (const bad of ["/", "/etc", "/etc/.", "//etc", "/tmp/../etc", "/etc/passwd", "/usr/bin", "/usr/lib/x", "/var/lib/docker", "/root", "/home", "/bin/sh"]) {
    assert.equal(isProtectedRemovePath(bad), true, bad + " 应被拒绝");
    await assert.rejects(() => removeRemote({ host: "h" }, bad), /拒绝删除系统路径/);
  }
  for (const ok of ["/root/node.json", "/home/user/file", "/var/www/site", "/usr/local/bin/sbm", "/opt/app", "/tmp/x"]) {
    assert.equal(isProtectedRemovePath(ok), false, ok + " 应可删");
  }
});

test("内部头只带 SSH 必需字段，不带 deploy_options/notes/ports", () => {
  const row = {
    id: 7, host: "203.0.113.9", ssh_port: 22, ssh_user: "root", auth_kind: "password",
    password: "secret", private_key: "", host_fingerprint: "SHA256:abc",
    deploy_options: '{"argoToken":"leak"}', notes: "n", ports_tcp: "[443]", status: "ok"
  };
  const decoded = decodeVpsHeader(encodeVpsHeader(row));
  assert.deepEqual(Object.keys(decoded).sort(), ["auth_kind", "host", "host_fingerprint", "id", "password", "private_key", "ssh_port", "ssh_user"]);
  assert.equal(decoded.deploy_options, undefined);
});
