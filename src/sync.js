// 同步：从 VPS 取节点链接 → 落 D1 → 推到 Sub-Store；部署结束后由轮询接口触发。
import { LINKS_COMMANDS, extractLinks, linksToNodes } from "./deploy.mjs";
import { exec } from "./ssh.js";
import { createClient, upsertSubscription, removeSubscriptionIfExists } from "./substore.mjs";

export function subscriptionName(vps, settings) {
  const prefix = String((settings && settings.nodeNamePrefix) || "").trim();
  const base = String(vps.name || "").trim() || String(vps.host || "").trim();
  return prefix ? prefix + "-" + base : base;
}

export async function collectLinks(vps, options = {}) {
  const script = options.script || "sbm";
  const command = LINKS_COMMANDS[script] || LINKS_COMMANDS.sbm;
  const runner = typeof options.exec === "function" ? options.exec : exec;
  const result = await runner(vps, command, { timeoutMs: options.timeoutMs || 60000 });
  const raw = result.stdout || "";
  return { links: extractLinks(raw), raw, exitCode: result.code };
}

function parseDeployOptions(row) {
  const value = row && (row.deployOptions != null ? row.deployOptions : row.deploy_options);
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

export async function resolveSyncScript(store, row, options = {}) {
  const saved = parseDeployOptions(row);
  const defaults = typeof store.getDefaultSettings === "function" ? await store.getDefaultSettings() : {};
  const candidates = [options.script, saved.script, defaults && defaults.script, "sbm"];
  return candidates.find((script) => typeof script === "string" && Object.prototype.hasOwnProperty.call(LINKS_COMMANDS, script)) || "sbm";
}

export async function syncVps(store, row, options = {}) {
  const script = await resolveSyncScript(store, row, options);
  const { links, raw, exitCode } = await collectLinks(row, { ...options, script });
  if (!links.length) {
    const seen = String(raw || "").replace(/\s+/g, " ").trim().slice(0, 200);
    throw new Error(
      "VPS 上没有拿到节点链接（退出码 " + exitCode + "）。确认节点已部署，或脚本的导出命令可用。" +
        (seen ? " 远端输出：" + seen : " 远端没有任何输出。")
    );
  }
  const nodes = linksToNodes(links, row.host);
  if (!nodes.length) {
    throw new Error("VPS 上读到了链接，但都不是可解析的有效节点；已保留原有节点。");
  }
  await store.replaceNodes(row.id, options.deploymentId || null, nodes);
  await store.logEvent("sync", "从 " + row.host + " 读到 " + nodes.length + " 个节点。", row.id);

  const settings = await store.getSubStoreSettings();
  const defaults = await store.getDefaultSettings();
  let pushed = null;
  if (settings.mode && settings.mode !== "off") {
    const client = createClient(settings);
    if (client) {
      if (settings.mode === "per-vps") {
        const name = subscriptionName(row, defaults);
        const extra = settings.collection ? { collection: settings.collection } : {};
        await upsertSubscription(client, name, nodes.map((node) => node.uri).join("\n") + "\n", extra);
        pushed = { name, count: nodes.length };
      } else {
        pushed = await pushShared(store, client, settings);
      }
    }
  }
  return { nodes: nodes.length, links: links.length, pushed };
}

// 共用订阅的展示内容：按 VPS 分组，每组用「# VPS 名称」标题，组与组之间空一行。
// Sub-Store 解析时会跳过空行；标题是注释行，解析器会忽略它，不影响节点导入。
export function buildSharedSubscription(rows, vpsRows) {
  const names = new Map();
  for (const vps of vpsRows || []) {
    const id = Number(vps && vps.id);
    if (!Number.isFinite(id)) continue;
    const title = String((vps && (vps.name || vps.host)) || "").replace(/[\r\n]+/g, " ").trim();
    names.set(id, title || ("VPS " + id));
  }
  const groups = new Map();
  let count = 0;
  for (const row of rows || []) {
    const uri = String((row && row.uri) || "").trim();
    if (!uri) continue;
    const rawId = row.vps_id != null ? row.vps_id : row.vpsId;
    const id = Number(rawId);
    const key = Number.isFinite(id) ? id : 0;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(uri);
    count += 1;
  }
  const blocks = [];
  for (const [id, lines] of groups) {
    if (!lines.length) continue;
    const title = names.get(id) || ("VPS " + id);
    blocks.push("# " + title + "\n" + lines.join("\n"));
  }
  return { content: blocks.length ? blocks.join("\n\n") + "\n" : "", count, vpsCount: blocks.length };
}

export async function pushShared(store, client, settings) {
  const rows = await store.listAllNodes();
  const vpsRows = typeof store.listVps === "function" ? await store.listVps() : [];
  const name = String(settings.sharedName || "vps-manager").trim() || "vps-manager";
  const built = buildSharedSubscription(rows, vpsRows);
  if (!built.count) {
    const removed = await removeSubscriptionIfExists(client, name);
    if (removed) await store.logEvent("substore", "已删除空的共享订阅「" + name + "」。", null);
    return { name, count: 0, removed };
  }
  const extra = settings.collection ? { collection: settings.collection } : {};
  await upsertSubscription(client, name, built.content, extra);
  await store.logEvent("substore", "已更新共享订阅「" + name + "」，共 " + built.count + " 个节点（" + built.vpsCount + " 台 VPS，按 VPS 分组）。", null);
  return { name, count: built.count };
}

export async function pushAll(store, options = {}) {
  const settings = await store.getSubStoreSettings();
  if (!settings.mode || settings.mode === "off") return { skipped: true };
  const client = createClient(settings);
  if (!client) throw new Error("Sub-Store 后端地址没配置。");
  if (settings.mode === "per-vps") {
    const defaults = await store.getDefaultSettings();
    const results = [];
    const existing = await client.listNames();
    const extra = settings.collection ? { collection: settings.collection } : {};
    const all = await store.listVps();
    const cursor = Math.max(0, Number(options.cursor) || 0);
    const limit = Number(options.limit) > 0 ? Number(options.limit) : all.length;
    const batch = all.slice(cursor, cursor + limit);
    for (const vps of batch) {
      const nodes = await store.listNodes(vps.id);
      const name = subscriptionName(vps, defaults);
      if (!nodes.length) {
        if (existing.includes(name)) {
          await client.remove(name);
          await store.logEvent("substore", "已删除空的每 VPS 订阅「" + name + "」。", vps.id);
          results.push({ name, count: 0, removed: true });
        }
        continue;
      }
      await upsertSubscription(client, name, nodes.map((node) => node.uri).join("\n") + "\n", extra);
      results.push({ name, count: nodes.length });
    }
    const nextCursor = cursor + batch.length < all.length ? cursor + batch.length : 0;
    return { pushed: results, nextCursor };
  }
  return { pushed: await pushShared(store, client, settings) };
}
