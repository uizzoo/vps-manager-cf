// API 路由：与 Node 版路径完全一致，前端 web/ 不用改就能跑；只有终端从 WS 换成一次性命令。
import { buildDeployPlan, normalizePortList, splitAssignedPorts, SCRIPTS, PROTOCOLS, DEFAULT_PROTOCOLS, KERNELS } from "./deploy.mjs";
import { parseVpsText } from "./parser.mjs";
import { testBackend, createClient, removeSubscriptionIfExists } from "./substore.mjs";
import { exec, readRemoteFile, writeRemoteFile, listDir, removeRemote, startDetached, pollLog } from "./ssh.js";
import { syncVps, pushAll, pushShared, subscriptionName } from "./sync.js";

export const META = {
  scripts: SCRIPTS.map((item) => ({ id: item.id, label: item.label, hint: item.hint, protocols: item.protocols })),
  protocols: PROTOCOLS,
  defaultProtocols: DEFAULT_PROTOCOLS,
  kernels: KERNELS
};

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }
  });
}

async function readBody(request) {
  const text = await request.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("请求体不是合法 JSON。");
  }
}

function publicVps(row) {
  const api = row && {
    id: row.id, name: row.name, host: row.host, sshPort: row.ssh_port, sshUser: row.ssh_user,
    authKind: row.auth_kind, hasPassword: Boolean(row.password), hasKey: Boolean(row.private_key),
    fingerprint: row.host_fingerprint, portsTcp: safeArray(row.ports_tcp), portsUdp: safeArray(row.ports_udp),
    deployOptions: publicDeployOptions(row.deploy_options),
    notes: row.notes, status: row.status, lastSeenAt: row.last_seen_at,
    createdAt: row.created_at, updatedAt: row.updated_at
  };
  // SSH 凭据只在 Worker 内部使用，不能随状态接口返回到浏览器。
  return api;
}

function safeArray(text) {
  try {
    const parsed = JSON.parse(text || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function safeObject(text) {
  try {
    const parsed = JSON.parse(text || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function publicDeployOptions(text) {
  const source = safeObject(text);
  const out = {};
  for (const key of ["script", "kernel", "protocols", "ports", "argoMode", "argoDomain", "argoTransport", "nodeName", "savedAt", "assigned", "startPort"]) {
    if (key in source) out[key] = source[key];
  }
  if (source.uuid) out.hasUuid = true;
  if (source.password) out.hasNodePassword = true;
  if (source.argoToken) out.hasArgoToken = true;
  return out;
}

// 部署记录只存了日志/退出码路径，脚本路径按同一 stamp 推回来，用来判断进程是否还活着。
function pathsFromDeployment(dep) {
  const logPath = String((dep && dep.log_path) || "");
  return { log: logPath, exit: String((dep && dep.exit_path) || ""), script: logPath.replace(/\.log$/, ".sh") };
}

function uniqueStamp() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
      return Date.now().toString(36) + "-" + globalThis.crypto.randomUUID().slice(0, 8);
    }
  } catch {
    // 下面用时间 + 随机串兜底。
  }
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

// 把一条还在 running 的部署收尾：拿到退出码就落状态，进程消失超过 20 秒且没有退出码也算失败。
// 成功时顺手同步节点，保证列表里马上能看到链接。
async function settleDeployment(store, dep, pollOverride, options = {}) {
  if (!dep || dep.status !== "running") return null;
  const row = await store.getVpsRow(dep.vps_id);
  if (!row) {
    const won = await store.finishDeployment(dep.id, { status: "failed", error: "VPS 记录已删除" });
    if (!won) return null;
    return { status: "failed", exitCode: null, text: "", state: "gone" };
  }
  const startedAt = Date.parse(dep.started_at || "") || 0;
  const elapsed = startedAt ? Date.now() - startedAt : 0;
  let poll = pollOverride;
  if (!poll) {
    try {
      poll = await pollLog(row, pathsFromDeployment(dep), 0, options.timeoutMs);
    } catch (error) {
      // 连不上就先保持 running；超过 15 分钟仍连不上，判失败并附上报错，免得界面永远转圈。
      if (elapsed > 15 * 60 * 1000) {
        const message = "收尾时连不上 VPS：" + ((error && error.message) || error);
        const won = await store.finishDeployment(dep.id, { status: "failed", error: message });
        if (!won) return null;
        await store.updateVps(dep.vps_id, { status: "error" });
        return { status: "failed", exitCode: null, text: "\n# " + message + "\n", state: "unknown" };
      }
      return null;
    }
  }
  let status = null;
  let exitCode = null;
  let note = "";
  if (poll && poll.state === "done") {
    exitCode = poll.exitCode;
    status = exitCode === 0 ? "ok" : "failed";
    if (exitCode === 0 && poll.text && /不支持|not found|No such/.test(poll.text)) note = "";
  } else if (poll && poll.state === "gone" && elapsed > 20000) {
    status = "failed";
    note = "\n# 远端没有写出退出码（脚本没跑起来或被中断），已按失败收尾。\n";
  }
  if (!status) return null;
  const detail = status === "ok" ? "" : (poll.state === "done" ? "退出码 " + exitCode : "脚本没有产生退出码（可能缺 bash / 没装成功）");
  // 条件更新抢占收尾权：多个轮询/定时任务同时到达时，只有抢到的那一个允许执行同步。
  const won = await store.finishDeployment(dep.id, { status, exitCode, error: detail });
  if (!won) return null;
  await store.updateVps(dep.vps_id, { status: status === "ok" ? "deployed" : "error", lastSeenAt: store.nowIso() });
  await store.logEvent("deploy", (status === "ok" ? "部署完成：" : "部署失败：") + row.host, dep.vps_id);
  let text = note;
  let finalStatus = status;
  let finalError = detail;
  if (status === "ok") {
    try {
      const result = await syncVps(store, row, { script: dep.script, deploymentId: dep.id, timeoutMs: options.timeoutMs });
      text += "\n# 已同步 " + result.nodes + " 个节点" + (result.pushed ? "，并更新 Sub-Store：「" + result.pushed.name + "」" : "") + "\n";
    } catch (error) {
      finalStatus = "sync_error";
      finalError = "安装完成，但同步节点失败：" + String((error && error.message) || error);
      await store.finishDeployment(dep.id, { status: finalStatus, error: finalError }, { force: true });
      await store.updateVps(dep.vps_id, { status: "error" });
      await store.logEvent("sync", "部署后同步失败：" + row.host + "：" + finalError, dep.vps_id);
      text += "\n# " + finalError + "\n";
    }
  } else if (detail) {
    text += "\n# " + detail + "\n";
  }
  return { status: finalStatus, exitCode, text, state: poll ? poll.state : "unknown", error: finalError };
}

function vpsInputFromBody(body) {
  const out = {};
  for (const key of ["name", "host", "sshUser", "password", "privateKey", "notes"]) if (key in body) out[key] = body[key];
  if ("sshPort" in body) out.sshPort = Number(body.sshPort) || 22;
  if ("authKind" in body) out.authKind = body.authKind === "key" ? "key" : "password";
  if ("portsTcp" in body) out.portsTcp = normalizePortList(body.portsTcp);
  if ("portsUdp" in body) out.portsUdp = normalizePortList(body.portsUdp);
  if ("deployOptions" in body) out.deployOptions = body.deployOptions && typeof body.deployOptions === "object" ? body.deployOptions : {};
  return out;
}

async function requireVps(store, id) {
  const row = await store.getVpsRow(id);
  if (!row) {
    const error = new Error("VPS 不存在。");
    error.status = 404;
    throw error;
  }
  return row;
}

export async function handleApi(request, env, ctx, store, session) {
  const method = request.method || "GET";
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const query = url.searchParams;

  if (path === "/api/meta" && method === "GET") return json({ ok: true, meta: META });

  if (path === "/api/state" && method === "GET") {
    const rows = await store.listVps();
    const vps = [];
    for (const row of rows) {
      const nodes = await store.listNodes(row.id);
      vps.push({ ...(await store.vpsRowToApi(row)), id: row.id, nodeCount: nodes.length });
    }
    const events = await store.listEvents(60);
    return json({
      ok: true,
      vps,
      settings: await store.publicSettings(),
      meta: META,
      events: events.map((row) => ({ id: row.id, at: row.at, kind: row.kind, message: row.message, vpsId: row.vps_id }))
    });
  }

  if (path === "/api/parse" && method === "POST") {
    const body = await readBody(request);
    return json({ ok: true, ...parseVpsText(String(body.text || "")) });
  }

  if (path === "/api/vps" && method === "POST") {
    const body = await readBody(request);
    const input = vpsInputFromBody(body);
    if (!input.host) throw new Error("缺少 VPS 地址。");
    if (!input.name) input.name = input.host;
    let id;
    try {
      id = await store.createVps(input);
    } catch (error) {
      if (/UNIQUE/i.test(String(error && error.message))) throw new Error("这台 VPS 已经在列表里了（同 IP + 同 SSH 端口）。");
      throw error;
    }
    await store.logEvent("vps", "新增 VPS " + input.host, id);
    return json({ ok: true, id, vps: publicVps(await store.getVpsRow(id)) });
  }

  const vpsMatch = path.match(/^\/api\/vps\/(\d+)(\/[a-z]+)?$/);
  if (vpsMatch) {
    const id = Number(vpsMatch[1]);
    const action = vpsMatch[2] || "";

    if (!action && method === "GET") {
      const row = await requireVps(store, id);
      for (const dep of (await store.listDeployments(id)).filter((item) => item.status === "running").slice(0, 3)) {
        try {
          await settleDeployment(store, dep);
        } catch {
          // 单条收尾失败不影响整体返回，下次轮询再试。
        }
      }
      const nodes = await store.listNodes(id);
      const deployments = await store.listDeployments(id);
      return json({
        ok: true,
        vps: publicVps(row),
        nodes: nodes.map((node) => store.nodeToApi(node)),
        deployments: deployments.map((dep) => store.deploymentToApi(dep))
      });
    }

    if (!action && method === "PATCH") {
      const body = await readBody(request);
      await requireVps(store, id);
      await store.updateVps(id, vpsInputFromBody(body));
      return json({ ok: true, vps: publicVps(await store.getVpsRow(id)) });
    }

    if (!action && method === "DELETE") {
      const row = await requireVps(store, id);
      const settings = await store.getSubStoreSettings();
      const defaults = await store.getDefaultSettings();
      await store.deleteVps(id);
      await store.logEvent("vps", "删除 VPS " + row.host, null);
      let cleanupError = "";
      try {
        if (settings.mode && settings.mode !== "off") {
          const client = createClient(settings);
          if (client) {
            if (settings.mode === "per-vps") {
              const name = subscriptionName(row, defaults);
              const removed = await removeSubscriptionIfExists(client, name);
              if (removed) await store.logEvent("substore", "已删除 VPS 对应的订阅「" + name + "」。", null);
            } else {
              await pushShared(store, client, settings);
            }
          }
        }
      } catch (error) {
        cleanupError = String((error && error.message) || error);
        await store.logEvent("substore", "删除 VPS 后清理远端订阅失败：" + cleanupError, null);
      }
      return json(cleanupError ? { ok: true, cleanupError } : { ok: true });
    }

    if (action === "/test" && method === "POST") {
      const row = await requireVps(store, id);
      const probe = [
        "echo CONNECTED",
        "uname -sm",
        "sed -n '1,3p' /etc/os-release 2>/dev/null",
        "id -u",
        "for c in curl wget tar gzip bash jq openssl apk apt-get setsid; do if command -v \"$c\" >/dev/null 2>&1; then echo \"$c=ok\"; else echo \"$c=missing\"; fi; done"
      ].join("; ");
      const result = await exec(row, probe, { timeoutMs: 60000 });
      const output = result.stdout || "";
      const ok = result.code === 0 && /CONNECTED/.test(output);
      await store.updateVps(id, { status: ok ? "ok" : "error", lastSeenAt: ok ? store.nowIso() : "" });
      await store.logEvent("ssh", (ok ? "连接成功：" : "连接失败：") + row.host, id);
      return json({ ok, exitCode: result.code, output, stderr: result.stderr });
    }

    if (action === "/exec" && method === "POST") {
      const row = await requireVps(store, id);
      const body = await readBody(request);
      const command = String(body.command || "").trim();
      if (!command) throw new Error("命令不能为空。");
      const result = await exec(row, command, { timeoutMs: Math.min(Number(body.timeoutMs) || 60000, 120000) });
      return json({ ok: true, code: result.code, stdout: result.stdout, stderr: result.stderr });
    }

    if (action === "/deploy" && method === "POST") {
      const body = await readBody(request);
      const row = await requireVps(store, id);
      const saved = safeObject(row.deploy_options);
      const input = { ...body };
      // 接口不回传密钥；请求里留空时沿用数据库里上一次部署的密钥。
      if (!input.uuid && saved.uuid) input.uuid = saved.uuid;
      if (!input.password && saved.password) input.password = saved.password;
      if (input.argoMode === "token" && !input.argoToken && saved.argoToken) input.argoToken = saved.argoToken;
      const defaults = await store.getDefaultSettings();
      const plan = buildDeployPlan(row, input, defaults);
      // 同一台机器上一轮如果还挂着 running，先收尾，避免界面一直显示「部署中」。
      for (const dep of (await store.listDeployments(id)).filter((item) => item.status === "running").slice(0, 3)) {
        try {
          await settleDeployment(store, dep);
        } catch {
          // 收尾失败就继续部署，不做阻断。
        }
      }
      const stamp = uniqueStamp();
      const paths = {
        script: "/tmp/vpsm-" + stamp + ".sh",
        log: "/tmp/vpsm-" + stamp + ".log",
        exit: "/tmp/vpsm-" + stamp + ".exit"
      };
      const depId = await store.createDeployment(id, plan.options.script, plan.options, paths.log, paths.exit);
      // 记住这次的参数（含节点密钥），务必在启动远端脚本前落库：
      // 否则脚本很快结束时，收尾同步读到的还是上一轮的 script/密钥。
      const portSplit = splitAssignedPorts(plan.options.protocols, plan.assigned);
      const persist = {
        script: plan.options.script,
        kernel: plan.options.kernel,
        protocols: plan.options.protocols,
        ports: plan.options.ports,
        assigned: plan.assigned,
        argoMode: plan.options.argoMode,
        argoDomain: plan.options.argoDomain,
        argoToken: plan.options.argoToken,
        argoTransport: plan.options.argoTransport,
        nodeName: plan.options.nodeName,
        startPort: plan.options.startPort,
        uuid: plan.options.uuid,
        password: plan.options.password,
        savedAt: store.nowIso()
      };
      await store.updateVps(id, { status: "deploying", lastSeenAt: store.nowIso(), deployOptions: persist, portsTcp: portSplit.tcp, portsUdp: portSplit.udp });
      await store.logEvent("deploy", "开始部署：" + row.host + "（" + plan.options.script + "）", id);
      try {
        await startDetached(row, paths, plan.command + "\n");
      } catch (error) {
        await store.finishDeployment(depId, { status: "failed", error: "启动失败：" + error.message });
        await store.updateVps(id, { status: "error" });
        throw error;
      }
      return json({ ok: true, deploymentId: depId, warnings: plan.warnings });
    }

    if (action === "/sync" && method === "POST") {
      const body = await readBody(request);
      const row = await requireVps(store, id);
      if ((await store.listDeployments(id)).some((item) => item.status === "running")) {
        const error = new Error("部署仍在进行中，结束后会自动同步；请稍候再试。");
        error.status = 409;
        throw error;
      }
      try {
        const result = await syncVps(store, row, { script: body.script });
        await store.updateVps(id, { status: "deployed", lastSeenAt: store.nowIso() });
        const nodes = await store.listNodes(id);
        return json({ ok: true, ...result, nodes: nodes.map((node) => store.nodeToApi(node)) });
      } catch (error) {
        const message = String((error && error.message) || error);
        await store.updateVps(id, { status: "error" });
        await store.logEvent("sync", "手动同步失败：" + row.host + "：" + message, id);
        throw error;
      }
    }

    if (action === "/files" && method === "GET") {
      const row = await requireVps(store, id);
      const target = query.get("path") || "/";
      return json({ ok: true, path: target, entries: await listDir(row, target) });
    }

    if (action === "/file" && method === "GET") {
      const row = await requireVps(store, id);
      const target = query.get("path");
      if (!target) throw new Error("缺少 path 参数。");
      return json({ ok: true, path: target, content: await readRemoteFile(row, target) });
    }

    if (action === "/file" && method === "PUT") {
      const row = await requireVps(store, id);
      const body = await readBody(request);
      if (!body.path) throw new Error("缺少 path 参数。");
      await writeRemoteFile(row, body.path, String(body.content == null ? "" : body.content));
      return json({ ok: true });
    }

    if (action === "/file" && method === "DELETE") {
      const row = await requireVps(store, id);
      const target = query.get("path");
      if (!target) throw new Error("缺少 path 参数。");
      await removeRemote(row, target);
      return json({ ok: true });
    }
  }

  if (path === "/api/sync" && method === "POST") {
    return json({ ok: true, ...(await pushAll(store)) });
  }

  const logMatch = path.match(/^\/api\/deployments\/(\d+)\/log$/);
  if (logMatch && method === "GET") {
    const dep = await store.getDeployment(Number(logMatch[1]));
    if (!dep) {
      const error = new Error("部署记录不存在。");
      error.status = 404;
      throw error;
    }
    const after = Math.max(0, Math.floor(Number(query.get("after") || 0) || 0));
    const row = await store.getVpsRow(dep.vps_id);
    if (!row) throw new Error("这条部署记录对应的 VPS 已经删除了。");
    let poll;
    try {
      poll = await pollLog(row, pathsFromDeployment(dep), after);
    } catch (error) {
      // 部署本身已结束（例如安装成功但同步失败）时，即使 VPS 暂时连不上也应返回终态。
      if (dep.status !== "running") {
        return json({ ok: true, offset: after, text: "", status: dep.status, exitCode: dep.exit_code, finishedAt: dep.finished_at, state: "unknown", error: dep.error || "读取远端日志失败：" + ((error && error.message) || error) });
      }
      throw new Error("读取远端日志失败：" + ((error && error.message) || error) + "（VPS 可能已经失联）");
    }
    let text = poll.text || "";
    let status = dep.status;
    let exitCode = dep.exit_code;
    let finishedAt = dep.finished_at;
    let errorText = dep.error || "";
    if (dep.status === "running") {
      const settled = await settleDeployment(store, dep, poll);
      if (settled) {
        status = settled.status;
        exitCode = settled.exitCode;
        finishedAt = store.nowIso();
        if (settled.error) errorText = settled.error;
        text += settled.text;
      } else {
        const latest = await store.getDeployment(dep.id);
        if (latest && latest.status !== "running") {
          status = latest.status;
          exitCode = latest.exit_code;
          finishedAt = latest.finished_at;
          errorText = latest.error || "";
        }
      }
    }
    return json({ ok: true, offset: poll.offset, text, status, exitCode, finishedAt, state: poll.state, error: errorText });
  }
  if (path === "/api/settings" && method === "PUT") {
    const s = (await readBody(request)) || {};
    if (s.substore && typeof s.substore === "object") {
      const map = { backendUrl: "substore.backend", token: "substore.token", mode: "substore.mode", sharedName: "substore.sharedName", collection: "substore.collection", target: "substore.target" };
      for (const [key, setting] of Object.entries(map)) if (key in s.substore) await store.setSetting(setting, String(s.substore[key] == null ? "" : s.substore[key]));
    }
    if (s.defaults && typeof s.defaults === "object") {
      const map = { script: "default.script", sbmBase: "default.sbmBase", fscarmenUrl: "default.fscarmenUrl", nodeNamePrefix: "default.nodeNamePrefix" };
      for (const [key, setting] of Object.entries(map)) if (key in s.defaults) await store.setSetting(setting, String(s.defaults[key] == null ? "" : s.defaults[key]));
      if (Array.isArray(s.defaults.protocols)) await store.setSetting("default.protocols", JSON.stringify(s.defaults.protocols));
    }
    if (s.sync && typeof s.sync === "object") {
      if ("autoSync" in s.sync) await store.setSetting("sync.auto", s.sync.autoSync ? "1" : "0");
      if ("intervalMs" in s.sync) {
        const requested = Number(s.sync.intervalMs);
        const interval = Number.isFinite(requested) && requested > 0 ? Math.min(86400000, Math.max(60000, Math.round(requested))) : 300000;
        await store.setSetting("sync.intervalMs", String(interval));
      }
    }
    return json({ ok: true, settings: await store.publicSettings() });
  }

  if (path === "/api/substore/test" && method === "POST") {
    const body = await readBody(request);
    const settings = await store.getSubStoreSettings();
    const payload = body && body.backendUrl ? { ...settings, backendUrl: body.backendUrl, token: body.token || settings.token } : settings;
    return json({ ok: true, ...(await testBackend(payload)) });
  }

  if (path === "/api/events" && method === "GET") {
    const events = await store.listEvents(200);
    return json({ ok: true, events: events.map((row) => ({ id: row.id, at: row.at, kind: row.kind, message: row.message, vpsId: row.vps_id })) });
  }

  return null;
}

export { settleDeployment, pathsFromDeployment };

export async function routeApi(request, env, ctx, store, session) {
  try {
    const response = await handleApi(request, env, ctx, store, session);
    if (response) return response;
    return json({ ok: false, error: "接口不存在：" + new URL(request.url).pathname }, 404);
  } catch (error) {
    const message = String((error && error.message) || error || "服务器错误");
    const status = error && Number(error.status) ? Number(error.status) : (/不存在/.test(message) ? 404 : 400);
    return json({ ok: false, error: message }, status);
  }
}
