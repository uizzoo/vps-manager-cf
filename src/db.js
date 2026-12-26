// D1 存储层：表结构与 Node 版一致，只是把 node:sqlite 换成 D1 预处理语句。

export const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS vps (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL DEFAULT '', host TEXT NOT NULL, ssh_port INTEGER NOT NULL DEFAULT 22, ssh_user TEXT NOT NULL DEFAULT 'root', auth_kind TEXT NOT NULL DEFAULT 'password', password TEXT NOT NULL DEFAULT '', private_key TEXT NOT NULL DEFAULT '', host_fingerprint TEXT NOT NULL DEFAULT '', ports_tcp TEXT NOT NULL DEFAULT '[]', ports_udp TEXT NOT NULL DEFAULT '[]', deploy_options TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'new', last_seen_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (host, ssh_port))",
  "CREATE TABLE IF NOT EXISTS deployments (id INTEGER PRIMARY KEY AUTOINCREMENT, vps_id INTEGER NOT NULL, script TEXT NOT NULL, options TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'running', exit_code INTEGER, error TEXT NOT NULL DEFAULT '', log_path TEXT NOT NULL DEFAULT '', exit_path TEXT NOT NULL DEFAULT '', started_at TEXT NOT NULL, finished_at TEXT NOT NULL DEFAULT '')",
  "CREATE TABLE IF NOT EXISTS nodes (id INTEGER PRIMARY KEY AUTOINCREMENT, vps_id INTEGER NOT NULL, deployment_id INTEGER, proto TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', host TEXT NOT NULL DEFAULT '', port INTEGER NOT NULL DEFAULT 0, fingerprint TEXT NOT NULL, uri TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (vps_id, fingerprint))",
  "CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, created_at TEXT NOT NULL, expires_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, vps_id INTEGER, kind TEXT NOT NULL, message TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_nodes_vps ON nodes(vps_id)",
  "CREATE INDEX IF NOT EXISTS idx_deploy_vps ON deployments(vps_id, id DESC)",
  "CREATE TABLE IF NOT EXISTS attempts (ip TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, reset_at TEXT NOT NULL)"
];

export function nowIso() {
  return new Date().toISOString().replace(/\.\d+Z$/, "Z");
}

export function jsonArray(text) {
  try {
    const parsed = JSON.parse(text || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
export function jsonObject(text) {
  try {
    const parsed = JSON.parse(text || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
  return {};
  }
}

function publicDeployOptions(text) {
  const source = jsonObject(text);
  const out = {};
  for (const key of ["script", "protocols", "ports", "argoMode", "argoDomain", "argoTransport", "nodeName", "savedAt", "assigned", "startPort"]) {
    if (key in source) out[key] = source[key];
  }
  if (source.uuid) out.hasUuid = true;
  if (source.password) out.hasNodePassword = true;
  if (source.argoToken) out.hasArgoToken = true;
  return out;
}

export function createStore(DB) {
  async function getSetting(key, fallback = "") {
    const row = await DB.prepare("SELECT v FROM settings WHERE k = ?").bind(key).first();
    return row && row.v != null ? row.v : fallback;
  }

  async function setSetting(key, value) {
    await DB.prepare("INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(key, String(value)).run();
  }

  async function logEvent(kind, message, vpsId = null) {
    await DB.prepare("INSERT INTO events (at, vps_id, kind, message) VALUES (?, ?, ?, ?)").bind(nowIso(), vpsId, kind, String(message).slice(0, 2000)).run();
  }

  function vpsRowToApi(row) {
    if (!row) return null;
  return {
      id: row.id,
      name: row.name,
      host: row.host,
      sshPort: row.ssh_port,
      sshUser: row.ssh_user,
      authKind: row.auth_kind,
      hasPassword: Boolean(row.password),
      hasKey: Boolean(row.private_key),
      fingerprint: row.host_fingerprint,
      portsTcp: jsonArray(row.ports_tcp),
      portsUdp: jsonArray(row.ports_udp),
       deployOptions: publicDeployOptions(row.deploy_options),
      notes: row.notes,
      status: row.status,
      lastSeenAt: row.last_seen_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  async function listVps() {
    const { results } = await DB.prepare("SELECT * FROM vps ORDER BY id ASC").all();
    return results || [];
  }

  async function getVpsRow(id) {
    return await DB.prepare("SELECT * FROM vps WHERE id = ?").bind(Number(id)).first();
  }

  async function createVps(input = {}) {
    const now = nowIso();
    const info = await DB.prepare("INSERT INTO vps (name, host, ssh_port, ssh_user, auth_kind, password, private_key, host_fingerprint, ports_tcp, ports_udp, deploy_options, notes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(
        String(input.name || ""),
        String(input.host || ""),
        Number(input.sshPort) || 22,
        String(input.sshUser || "root"),
        input.authKind === "key" ? "key" : "password",
        String(input.password || ""),
        String(input.privateKey || ""),
        String(input.fingerprint || ""),
        JSON.stringify(Array.isArray(input.portsTcp) ? input.portsTcp : []),
        JSON.stringify(Array.isArray(input.portsUdp) ? input.portsUdp : []),
        JSON.stringify(input.deployOptions && typeof input.deployOptions === "object" ? input.deployOptions : {}),
        String(input.notes || ""),
        String(input.status || "new"),
        now,
        now
      ).run();
    return Number(info.meta && info.meta.last_row_id);
  }

  const VPS_FIELDS = {
    name: "name",
    host: "host",
    sshPort: "ssh_port",
    sshUser: "ssh_user",
    authKind: "auth_kind",
    password: "password",
    privateKey: "private_key",
    fingerprint: "host_fingerprint",
    notes: "notes",
    status: "status",
    lastSeenAt: "last_seen_at",
    portsTcp: "ports_tcp",
    portsUdp: "ports_udp",
    deployOptions: "deploy_options"
  };

  async function updateVps(id, patch = {}) {
    const sets = [];
    const values = [];
    for (const [key, column] of Object.entries(VPS_FIELDS)) {
      if (!(key in patch)) continue;
      let value = patch[key];
      if (key === "portsTcp" || key === "portsUdp") value = JSON.stringify(Array.isArray(value) ? value : []);
      if (key === "deployOptions") value = JSON.stringify(value && typeof value === "object" && !Array.isArray(value) ? value : {});
      if (key === "sshPort") value = Number(value) || 22;
      sets.push(column + " = ?");
      values.push(value == null ? "" : value);
    }
    if (!sets.length) return false;
    sets.push("updated_at = ?");
    values.push(nowIso());
    values.push(Number(id));
    await DB.prepare("UPDATE vps SET " + sets.join(", ") + " WHERE id = ?").bind(...values).run();
    return true;
  }

  async function deleteVps(id) {
    await DB.batch([
      DB.prepare("DELETE FROM nodes WHERE vps_id = ?").bind(Number(id)),
      DB.prepare("DELETE FROM deployments WHERE vps_id = ?").bind(Number(id)),
      DB.prepare("DELETE FROM vps WHERE id = ?").bind(Number(id))
    ]);
  }

  async function createDeployment(vpsId, script, options, logPath, exitPath) {
    // 同一条 INSERT 内检查是否已有 running 部署，SQLite 串行写保证并发请求只有一个能成功。
    const info = await DB.prepare("INSERT INTO deployments (vps_id, script, options, status, log_path, exit_path, started_at) SELECT ?, ?, ?, 'running', ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM deployments WHERE vps_id = ? AND status = 'running')")
      .bind(Number(vpsId), String(script), JSON.stringify(options || {}), String(logPath), String(exitPath), nowIso(), Number(vpsId)).run();
    if (!info || !info.meta || Number(info.meta.changes || 0) < 1) {
      const error = new Error("这台 VPS 已有部署正在进行，请等待当前部署结束，或稍后重试。");
      error.status = 409;
      throw error;
    }
    return Number(info.meta && info.meta.last_row_id);
  }

  async function finishDeployment(id, patch = {}, options = {}) {
    const sets = ["status = ?", "finished_at = ?"];
    const values = [String(patch.status || "failed"), nowIso()];
    if ("exitCode" in patch) { sets.push("exit_code = ?"); values.push(patch.exitCode == null ? null : Number(patch.exitCode)); }
    if ("error" in patch) { sets.push("error = ?"); values.push(String(patch.error || "")); }
    values.push(Number(id));
    let sql = "UPDATE deployments SET " + sets.join(", ") + " WHERE id = ?";
    if (!options.force) sql += " AND status = 'running'";
    const info = await DB.prepare(sql).bind(...values).run();
    return Boolean(info && info.meta && Number(info.meta.changes || 0) > 0);
  }

  async function getDeployment(id) {
    return await DB.prepare("SELECT * FROM deployments WHERE id = ?").bind(Number(id)).first();
  }

  async function listDeployments(vpsId) {
    const { results } = await DB.prepare("SELECT * FROM deployments WHERE vps_id = ? ORDER BY id DESC LIMIT 30").bind(Number(vpsId)).all();
    return results || [];
  }

  function deploymentToApi(row) {
    if (!row) return null;
  return {
      id: row.id,
      vpsId: row.vps_id,
      script: row.script,
      status: row.status,
      exitCode: row.exit_code,
      error: row.error,
      startedAt: row.started_at,
      finishedAt: row.finished_at
    };
  }

  async function replaceNodes(vpsId, deploymentId, nodes) {
    const statements = [DB.prepare("DELETE FROM nodes WHERE vps_id = ?").bind(Number(vpsId))];
    for (const node of nodes || []) {
      statements.push(DB.prepare("INSERT INTO nodes (vps_id, deployment_id, proto, name, host, port, fingerprint, uri, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(vps_id, fingerprint) DO UPDATE SET name = excluded.name, host = excluded.host, port = excluded.port, uri = excluded.uri, updated_at = excluded.updated_at")
        .bind(Number(vpsId), deploymentId || null, String(node.proto || ""), String(node.name || ""), String(node.host || ""), Number(node.port) || 0, String(node.fingerprint || node.uri || ""), String(node.uri || ""), nowIso()));
    }
    // D1 batch 是事务性的：要么整批成功，要么全部回滚，避免中途失败只留下部分节点。
    await DB.batch(statements);
    return (nodes || []).length;
  }

  async function listNodes(vpsId) {
    const { results } = await DB.prepare("SELECT * FROM nodes WHERE vps_id = ? ORDER BY id ASC").bind(Number(vpsId)).all();
    return results || [];
  }

  function nodeToApi(row) {
    if (!row) return null;
  return { id: row.id, vpsId: row.vps_id, proto: row.proto, name: row.name, host: row.host, port: row.port, uri: row.uri, updatedAt: row.updated_at };
  }

  async function listEvents(limit = 60) {
    const { results } = await DB.prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").bind(Number(limit) || 60).all();
    return results || [];
  }

  async function publicSettings() {
    const keys = ["substore.backend", "substore.token", "substore.mode", "substore.sharedName", "substore.collection", "substore.target", "default.script", "default.protocols", "default.sbmBase", "default.fscarmenUrl", "default.nodeNamePrefix", "sync.auto", "sync.intervalMs"];
    const values = {};
    for (const key of keys) values[key] = await getSetting(key);
  return {
      substore: {
        backend: values["substore.backend"],
        hasToken: Boolean(values["substore.token"]),
        mode: values["substore.mode"] || "shared",
        sharedName: values["substore.sharedName"] || "vps-manager",
        collection: values["substore.collection"],
        target: values["substore.target"] || "singbox"
      },
      defaults: {
        script: values["default.script"] || "sbm",
        protocols: jsonArray(values["default.protocols"] || '["vless-xhttp-reality","anytls","hy2","tuic"]'),
        sbmBase: (!values["default.sbmBase"] || values["default.sbmBase"] === "https://dl.hand.cc.cd") ? "https://raw.githubusercontent.com/uizzoo/singbox-manager/main" : values["default.sbmBase"],
        fscarmenUrl: values["default.fscarmenUrl"] || "https://raw.githubusercontent.com/fscarmen/sing-box/main/sing-box.sh",
        nodeNamePrefix: values["default.nodeNamePrefix"] || ""
      },
      sync: {
        autoSync: (values["sync.auto"] || "1") === "1",
        intervalMs: Number(values["sync.intervalMs"] || "300000")
      }
    };
  }

  async function getSubStoreSettings() {
  return {
      backendUrl: await getSetting("substore.backend"),
      token: await getSetting("substore.token"),
      mode: await getSetting("substore.mode", "shared"),
      sharedName: await getSetting("substore.sharedName", "vps-manager"),
      collection: await getSetting("substore.collection"),
      target: await getSetting("substore.target", "singbox")
    };
  }

  async function getDefaultSettings() {
    const settings = await publicSettings();
    return settings.defaults;
  }

  async function bumpAttempt(ip, windowMs) {
    const now = Date.now();
    const row = await DB.prepare("SELECT * FROM attempts WHERE ip = ?").bind(String(ip)).first();
    if (!row || Date.parse(row.reset_at) < now) {
      await DB.prepare("INSERT INTO attempts (ip, count, reset_at) VALUES (?, 1, ?) ON CONFLICT(ip) DO UPDATE SET count = 1, reset_at = excluded.reset_at")
        .bind(String(ip), new Date(now + windowMs).toISOString()).run();
      return 1;
    }
    const count = Number(row.count) + 1;
    await DB.prepare("UPDATE attempts SET count = ? WHERE ip = ?").bind(count, String(ip)).run();
    return count;
  }

  async function resetAttempts(ip) {
    await DB.prepare("DELETE FROM attempts WHERE ip = ?").bind(String(ip)).run();
  }


  async function hashToken(token){const b=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(String(token)));return Array.from(new Uint8Array(b)).map(x=>x.toString(16).padStart(2,"0")).join("");}
  async function setSession(token, createdAt, expiresAt) { token=await hashToken(token);
    await DB.prepare("INSERT INTO sessions (token, created_at, expires_at) VALUES (?, ?, ?) ON CONFLICT(token) DO UPDATE SET created_at = excluded.created_at, expires_at = excluded.expires_at")
      .bind(String(token), String(createdAt), String(expiresAt)).run();
  }

  async function getSession(token) { token=await hashToken(token);
    return await DB.prepare("SELECT * FROM sessions WHERE token = ?").bind(String(token)).first();
  }

  async function dropSession(token) { token=await hashToken(token);
    await DB.prepare("DELETE FROM sessions WHERE token = ?").bind(String(token)).run();
  }

  async function clearSessions() { await DB.prepare("DELETE FROM sessions").run(); }
  async function purgeSessions() {
    await DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(nowIso()).run();
  }

  async function listAllNodes() {
    const { results } = await DB.prepare("SELECT * FROM nodes ORDER BY vps_id ASC, id ASC").all();
    return results || [];
  }

  async function listRunningDeployments() {
    const { results } = await DB.prepare("SELECT * FROM deployments WHERE status = 'running' ORDER BY started_at ASC, id ASC LIMIT 50").all();
    return results || [];
  }

  return {
    getSetting, setSetting, logEvent, vpsRowToApi, listVps, getVpsRow, createVps, updateVps, deleteVps,
    createDeployment, finishDeployment, getDeployment, listDeployments, listRunningDeployments, deploymentToApi,
    replaceNodes, listNodes, listAllNodes, nodeToApi, listEvents, publicSettings, getSubStoreSettings, getDefaultSettings,
    bumpAttempt, resetAttempts, setSession, getSession, dropSession, clearSessions, purgeSessions, nowIso, jsonArray, jsonObject
  };
}

export default { SCHEMA, createStore, nowIso, jsonArray, jsonObject };
