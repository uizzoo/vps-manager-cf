import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA, createStore } from "../src/db.js";

function makeD1(db) {
  const makeStmt = (sql, params = []) => ({
    bind(...values) { return makeStmt(sql, values); },
    async first() { return db.prepare(sql).get(...params) ?? null; },
    async all() { return { results: db.prepare(sql).all(...params) }; },
    async run() {
      const info = db.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
    }
  });
  return {
    prepare(sql) { return makeStmt(sql); },
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const statement of statements) out.push(await statement.run());
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
  };
}

function freshStore() {
  const db = new DatabaseSync(":memory:");
  for (const statement of SCHEMA) db.exec(statement);
  return { db, store: createStore(makeD1(db)) };
}

async function seedVps(store) {
  return store.createVps({
    name: "vmnet-南极",
    host: "203.0.113.10",
    sshPort: 19822,
    password: "ssh-secret",
    privateKey: "private-key",
    portsTcp: [19877, 19878],
    portsUdp: [19879, 19880],
    deployOptions: {
      script: "fscarmen",
      protocols: ["hy2"],
      ports: { udp: ["19879"] },
      argoMode: "token",
      argoDomain: "example.com",
      argoToken: "argo-token",
      uuid: "node-uuid",
      password: "node-password",
      assigned: { hy2: 19879 }
    }
  });
}

test("VPS 状态脱敏：不回传 SSH 密码/私钥，也不回传节点密钥明文", async () => {
  const { store } = freshStore();
  const id = await seedVps(store);
  const row = await store.getVpsRow(id);
  assert.equal(row.password, "ssh-secret");
  const api = store.vpsRowToApi(row);
  const text = JSON.stringify(api);
  assert.equal("password" in api, false);
  assert.equal("privateKey" in api, false);
  assert.equal(api.hasPassword, true);
  assert.equal(api.hasKey, true);
  for (const secret of ["ssh-secret", "private-key", "argo-token", "node-uuid", "node-password"]) {
    assert.equal(text.includes(secret), false, "不应泄漏 " + secret);
  }
  assert.equal(api.deployOptions.script, "fscarmen");
  assert.equal(api.deployOptions.hasArgoToken, true);
  assert.equal(api.deployOptions.hasUuid, true);
  assert.equal(api.deployOptions.hasNodePassword, true);
  assert.deepEqual(api.portsTcp, [19877, 19878]);
});

test("同一 VPS 只能有一条 running 部署，收尾抢占只成功一次", async () => {
  const { store } = freshStore();
  const id = await seedVps(store);
  const first = await store.createDeployment(id, "fscarmen", { script: "fscarmen" }, "/tmp/a.log", "/tmp/a.exit");
  await assert.rejects(
    () => store.createDeployment(id, "sbm", { script: "sbm" }, "/tmp/b.log", "/tmp/b.exit"),
    (error) => error.status === 409
  );
  assert.equal(await store.finishDeployment(first, { status: "ok", exitCode: 0 }), true);
  assert.equal(await store.finishDeployment(first, { status: "failed", error: "后到" }), false);
  let dep = await store.getDeployment(first);
  assert.equal(dep.status, "ok");
  assert.equal(dep.exit_code, 0);
  assert.equal(await store.finishDeployment(first, { status: "sync_error", error: "同步失败" }, { force: true }), true);
  dep = await store.getDeployment(first);
  assert.equal(dep.status, "sync_error");
  assert.equal(dep.error, "同步失败");
  const second = await store.createDeployment(id, "sbm", { script: "sbm" }, "/tmp/b.log", "/tmp/b.exit");
  assert.ok(second > first);
});

test("replaceNodes 批量事务：中途失败会回滚，不会只剩空节点", async () => {
  const { db, store } = freshStore();
  const id = await seedVps(store);
  await store.replaceNodes(id, null, [{ proto: "vless", name: "旧", host: "203.0.113.10", port: 19877, fingerprint: "old", uri: "vless://old@203.0.113.10:19877" }]);
  db.exec("CREATE TRIGGER fail_bad BEFORE INSERT ON nodes WHEN NEW.uri = 'bad' BEGIN SELECT RAISE(ABORT, 'boom'); END;");
  await assert.rejects(() => store.replaceNodes(id, null, [
    { proto: "vless", name: "新", host: "203.0.113.10", port: 19878, fingerprint: "new", uri: "vless://new@203.0.113.10:19878" },
    { proto: "hy2", name: "坏", host: "203.0.113.10", port: 19879, fingerprint: "bad", uri: "bad" }
  ]), /boom/);
  const nodes = await store.listNodes(id);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].uri, "vless://old@203.0.113.10:19877");
});

test("删除 VPS 时节点和部署记录一起清掉", async () => {
  const { store } = freshStore();
  const id = await seedVps(store);
  await store.createDeployment(id, "fscarmen", {}, "/tmp/x.log", "/tmp/x.exit");
  await store.replaceNodes(id, null, [{ proto: "hy2", name: "a", host: "203.0.113.10", port: 19879, fingerprint: "a", uri: "hy2://a@203.0.113.10:19879" }]);
  await store.deleteVps(id);
  assert.equal(await store.getVpsRow(id), null);
  assert.deepEqual(await store.listNodes(id), []);
  assert.deepEqual(await store.listDeployments(id), []);
});

test("设置接口不返回 Sub-Store 令牌明文，同步间隔按保存值读取", async () => {
  const { store } = freshStore();
  await store.setSetting("substore.token", "sub-token");
  await store.setSetting("substore.backend", "https://sub.example");
  await store.setSetting("sync.intervalMs", "120000");
  const settings = await store.publicSettings();
  assert.equal(JSON.stringify(settings).includes("sub-token"), false);
  assert.equal(settings.substore.hasToken, true);
  assert.equal(settings.substore.backend, "https://sub.example");
  assert.equal(settings.sync.intervalMs, 120000);
});
