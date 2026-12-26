import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSharedSubscription, pushShared, resolveSyncScript, syncVps } from '../src/sync.js';

test('shared subscription groups nodes by VPS with blank lines and VPS headers', () => {
  const rows = [
    { vps_id: 1, uri: 'vless://a@1.1.1.1:443#a1' },
    { vps_id: 1, uri: 'hy2://b@1.1.1.1:8443#a2' },
    { vps_id: 2, uri: 'vless://c@2.2.2.2:443#b1' },
    { vps_id: 3, uri: 'vless://d@3.3.3.3:443#c1' }
  ];
  const vps = [
    { id: 1, name: '香港-1', host: '1.1.1.1' },
    { id: 2, name: '日本 2', host: '2.2.2.2' },
    { id: 3, name: '\u7f8e\u56fd\n3', host: '3.3.3.3' }
  ];
  const built = buildSharedSubscription(rows, vps);
  assert.equal(built.count, 4);
  assert.equal(built.vpsCount, 3);
  assert.equal(built.content,
    '# 香港-1\n' +
    'vless://a@1.1.1.1:443#a1\nhy2://b@1.1.1.1:8443#a2\n' +
    '\n' +
    '# 日本 2\nvless://c@2.2.2.2:443#b1\n' +
    '\n' +
    '# 美国 3\nvless://d@3.3.3.3:443#c1\n'
  );
});

test('pushShared writes grouped content and updates the shared subscription', async () => {
  let written = null;
  const client = {
    async listNames() { return []; },
    async create(name, content) { written = { name, content }; }
  };
  const events = [];
  const store = {
    async listAllNodes() { return [
      { vps_id: 1, uri: 'vless://a@1.1.1.1:443#a1' },
      { vps_id: 2, uri: 'tuic://c@2.2.2.2:8443#b1' }
    ]; },
    async listVps() { return [{ id: 1, name: '节点甲' }, { id: 2, name: '节点乙' }]; },
    async logEvent(...args) { events.push(args); }
  };
  const result = await pushShared(store, client, { sharedName: 'my-sub' });
  assert.deepEqual(result, { name: 'my-sub', count: 2 });
  assert.equal(written.name, 'my-sub');
  assert.equal(written.content, '# 节点甲\nvless://a@1.1.1.1:443#a1\n\n# 节点乙\ntuic://c@2.2.2.2:8443#b1\n');
  assert.match(events[0][1], /2 个节点（2 台 VPS，按 VPS 分组）/);
});

test('buildSharedSubscription falls back to VPS id when no name exists', () => {
  const built = buildSharedSubscription([{ vps_id: 9, uri: 'vless://x@9.9.9.9:443#x' }], []);
  assert.equal(built.content, '# VPS 9\nvless://x@9.9.9.9:443#x\n');
});

test('resolveSyncScript prefers explicit, saved, then default script', async () => {
  const store = { async getDefaultSettings() { return { script: 'fscarmen' }; } };
  assert.equal(await resolveSyncScript(store, { deploy_options: JSON.stringify({ script: 'sbm' }) }, {}), 'sbm');
  assert.equal(await resolveSyncScript(store, { deployOptions: { script: 'fscarmen' } }, { script: 'sbm' }), 'sbm');
  assert.equal(await resolveSyncScript(store, {}, {}), 'fscarmen');
  assert.equal(await resolveSyncScript(store, {}, { script: 'unknown' }), 'fscarmen');
});

function b64(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

function fakeStore(settings = {}) {
  const calls = { replaced: [], events: [] };
  return {
    calls,
    async getDefaultSettings() { return { script: 'sbm', nodeNamePrefix: '' }; },
    async getSubStoreSettings() { return settings; },
    async replaceNodes(...args) { calls.replaced.push(args); },
    async logEvent(...args) { calls.events.push(args); }
  };
}

test('同步时链接全部不可解析会报错并保留原有节点', async () => {
  const store = fakeStore({ mode: 'off' });
  const bad = 'vmess://' + b64(JSON.stringify({ add: '', port: 443 }));
  await assert.rejects(
    () => syncVps(store, { id: 1, host: '1.1.1.1' }, { exec: async () => ({ stdout: b64(bad), code: 0 }) }),
    /都不是可解析的有效节点/
  );
  assert.equal(store.calls.replaced.length, 0);
});

test('同步只写入有效节点，每 VPS 订阅也不会夹带损坏链接', async () => {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
    const data = init.method === 'GET' ? { status: 'success', data: {} } : { status: 'success' };
    return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const store = fakeStore({ backendUrl: 'https://sub.test', token: 'tok', mode: 'per-vps', sharedName: 'shared', collection: 'c', target: 'singbox' });
    const broken = 'vmess://' + b64(JSON.stringify({ add: '', port: 443 }));
    const valid = 'vless://id@1.2.3.4:443#valid';
    const result = await syncVps(store, { id: 1, host: '1.2.3.4', name: '甲' }, { exec: async () => ({ stdout: b64([valid, broken].join('\n')), code: 0 }) });
    assert.equal(result.nodes, 1);
    assert.equal(store.calls.replaced.length, 1);
    assert.equal(store.calls.replaced[0][2].length, 1);
    assert.equal(store.calls.replaced[0][2][0].uri, valid);
    const created = requests.find((item) => item.method === 'POST');
    assert.ok(created);
    assert.equal(created.body.name, '甲');
    assert.equal(created.body.content, valid + '\n');
  } finally {
    globalThis.fetch = original;
  }
});

test('空节点共享订阅会远端删除而不是保留旧内容', async () => {
  const calls = [];
  const client = {
    async listNames() { return ['my-sub']; },
    async remove(name) { calls.push(name); }
  };
  const events = [];
  const store = {
    async listAllNodes() { return []; },
    async listVps() { return []; },
    async logEvent(...args) { events.push(args); }
  };
  const result = await pushShared(store, client, { sharedName: 'my-sub' });
  assert.deepEqual(result, { name: 'my-sub', count: 0, removed: true });
  assert.deepEqual(calls, ['my-sub']);
  assert.match(events[0][1], /删除空的共享订阅/);
});
