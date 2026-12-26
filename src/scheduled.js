// 定时任务：严格限量 + 时间预算 + 防重叠。
// 旧版每分钟串行 settle 全部 running 部署（最多 50 条，每条 SSH 轮询 30s、
// 成功后再同步 60s），再无上限推送 Sub-Store，必然超过 Worker 时限被杀。
export const CRON_BUDGET_MS = 20000;
export const CRON_MAX_DEPLOYMENTS = 3;
export const CRON_PUSH_BATCH = 5;
export const CRON_LOCK_MS = 4 * 60 * 1000;

export async function runScheduled(store, deps = {}) {
  const now = deps.now || (() => Date.now());
  const budgetMs = deps.budgetMs || CRON_BUDGET_MS;
  const deadline = now() + budgetMs;
  const remaining = () => deadline - now();

  // 防重叠：上一轮还没跑完（或被杀后锁未过期）就跳过本轮。
  const lockAt = Date.parse((await store.getSetting("cron.lockAt")) || "") || 0;
  if (lockAt && now() - lockAt < CRON_LOCK_MS) return { skipped: "locked" };
  await store.setSetting("cron.lockAt", new Date(now()).toISOString());
  try {
    let settled = 0;
    const running = await store.listRunningDeployments();
    for (const dep of running.slice(0, deps.maxDeployments || CRON_MAX_DEPLOYMENTS)) {
      if (remaining() < 3000) break;
      try {
        // 单条 SSH 轮询/同步超时不超过剩余预算，留 1s 收尾。
        await deps.settle(store, dep, { timeoutMs: Math.max(2000, Math.min(15000, remaining() - 1000)) });
        settled += 1;
      } catch {
        // 连不上留给下一轮。
      }
    }

    const settings = await store.publicSettings();
    if (!settings.sync.autoSync || !settings.substore.backend) return { settled };
    if (remaining() < 3000) return { settled, pushSkipped: "budget" };
    const intervalMs = Math.max(60000, Number(settings.sync.intervalMs) || 300000);
    const cursor = Number(await store.getSetting("sync.pushCursor")) || 0;
    const lastAttempt = Date.parse((await store.getSetting("sync.lastAttemptAt")) || "") || 0;
    // 上一轮没推完（cursor 非 0）时不受间隔限制，下一轮接着推。
    if (!cursor && lastAttempt && now() - lastAttempt < intervalMs) return { settled };
    if (!cursor) await store.setSetting("sync.lastAttemptAt", new Date(now()).toISOString());
    try {
      const result = await deps.push(store, { limit: CRON_PUSH_BATCH, cursor });
      const nextCursor = result && Number(result.nextCursor) || 0;
      await store.setSetting("sync.pushCursor", String(nextCursor));
      return { settled, pushed: true, nextCursor };
    } catch (error) {
      await store.logEvent("substore", "定时推送失败：" + error.message, null);
      return { settled, pushError: error.message };
    }
  } finally {
    await store.setSetting("cron.lockAt", "").catch(() => {});
  }
}
