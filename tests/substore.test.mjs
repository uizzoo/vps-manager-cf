import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient, request } from '../src/substore.mjs';

// Sub-Store 后端常挂在 301/302 后面（裸域名跳 https、面板加了前缀路径）。
// Workers 里 redirect:'error' 需要 fetch_redirect_error 兼容标志，所以客户端自己 redirect:'manual' 再安全跟跳。

const okJson = (data) => new Response(JSON.stringify({ status: 'success', data }), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});

test('follows a same-origin redirect to https and keeps the bearer token', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method, auth: init.headers.authorization, redirect: init.redirect });
    if (calls.length === 1) {
      return new Response(null, { status: 301, headers: { location: '/api/subs' } });
    }
    return okJson({ a: { name: 'a' } });
  };
  try {
    const names = await request('https://old.test', 'tok', 'GET', '/api/subs');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, 'https://old.test/api/subs');
    assert.equal(calls[1].auth, 'Bearer tok');
    assert.equal(calls[0].redirect, 'manual');
    const client = createClient({ backendUrl: 'https://old.test', token: 'tok' });
    assert.ok(client);
  } finally {
    globalThis.fetch = original;
  }
});

test('refuses a redirect from https down to http', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 302, headers: { location: 'http://plain.test/api/subs' } });
  try {
    await assert.rejects(() => request('https://old.test', '', 'GET', '/api/subs'), /连不上 Sub-Store/);
  } finally {
    globalThis.fetch = original;
  }
});

test('refuses a redirect that crosses to another origin', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(null, { status: 301, headers: { location: 'https://elsewhere.test/api/subs' } });
  try {
    await assert.rejects(() => request('https://old.test', 't', 'GET', '/api/subs'), /另一个站点/);
  } finally {
    globalThis.fetch = original;
  }
});

test('a write request that would be redirected asks the user to fix the address', async () => {
  const original = globalThis.fetch;
  const methods = [];
  globalThis.fetch = async (url, init) => {
    methods.push(init.method);
    return new Response(null, { status: 307, headers: { location: 'https://old.test/api/sub/x' } });
  };
  try {
    await assert.rejects(() => request('https://old.test', 't', 'PATCH', '/api/sub/x', {}), /填成跳转后的地址/);
    assert.deepEqual(methods, ['PATCH']);
  } finally {
    globalThis.fetch = original;
  }
});

