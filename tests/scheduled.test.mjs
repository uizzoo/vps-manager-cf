import test from 'node:test';
import assert from 'node:assert/strict';
import { runScheduled } from '../src/scheduled.js';

function fakeStore(overrides = {}) {
  const settings = new Map(Object.entries(overrides.settings || {}));
  return {
    settings,
    async getSetting(k) { return settings.get(k) || ''; },
    async setSetting(k, v) { settings.set(k, v); },
    async listRunningDeployments() { return overrides.running || []; },
    async publicSettings() { return overrides.public || { sync: { autoSync: false }, substore: {} }; },
    async logEvent() {}
  };
}

test('scheduled settles at most 3 deployments per run with bounded timeout', async () => {
  const running = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, status: 'running' }));
  const seen = [];
  const store = fakeStore({ running });
  const result = await runScheduled(store, {
    settle: async (s, dep, opts) => { seen.push([dep.id, opts.timeoutMs]); },
    push: async () => ({})
  });
  assert.equal(result.settled, 3);
  assert.equal(seen.length, 3);
  assert.ok(seen.every(([, t]) => t > 0 && t <= 15000));
  assert.equal(store.settings.get('cron.lockAt'), '');
});

test('scheduled skips when previous run lock is fresh', async () => {
  const store = fakeStore({ settings: { 'cron.lockAt': new Date().toISOString() }, running: [{ id: 1 }] });
  let called = false;
  const result = await runScheduled(store, { settle: async () => { called = true; }, push: async () => ({}) });
  assert.deepEqual(result, { skipped: 'locked' });
  assert.equal(called, false);
});

test('scheduled stops settling when budget exhausted', async () => {
  let clock = 1000000;
  const store = fakeStore({ running: [{ id: 1 }, { id: 2 }, { id: 3 }] });
  const result = await runScheduled(store, {
    now: () => clock,
    budgetMs: 20000,
    settle: async () => { clock += 19000; },
    push: async () => ({})
  });
  assert.equal(result.settled, 1);
});

test('scheduled push is batched and cursor resumes next run', async () => {
  const pub = { sync: { autoSync: true, intervalMs: 300000 }, substore: { backend: 'x' } };
  const store = fakeStore({ public: pub });
  const calls = [];
  const deps = {
    settle: async () => {},
    push: async (s, opts) => { calls.push(opts); return { nextCursor: opts.cursor ? 0 : 5 }; }
  };
  const first = await runScheduled(store, deps);
  assert.equal(first.nextCursor, 5);
  assert.deepEqual(calls[0], { limit: 5, cursor: 0 });
  // 间隔内但 cursor 未推完：仍继续。
  const second = await runScheduled(store, deps);
  assert.equal(second.nextCursor, 0);
  assert.deepEqual(calls[1], { limit: 5, cursor: 5 });
  // 推完后间隔内跳过。
  const third = await runScheduled(store, deps);
  assert.equal(calls.length, 2);
  assert.equal(third.pushed, undefined);
});
