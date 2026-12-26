// Sub-Store 客户端：只做「列出订阅名 / 新建 / 更新 / 删除」，语义与 sbm 的 sub_push 一致。
const MAX_BYTES = 4 * 1024 * 1024;

export function normalizeBackend(url) {
  let text = String(url || "").trim();
  if (!text) return "";
  // 允许只填域名或 IP:端口，默认按 https 处理；已经是 http(s) 的原样保留。
  if (!/^https?:\/\//i.test(text) && /^[a-z0-9.-]+(?::\d+)?(?:\/.*)?$/i.test(text)) text = "https://" + text;
  if (!/^https?:\/\//i.test(text)) return "";
  text = text.replace(/\?.*$/, "").replace(/#.*$/, "");
  text = text.replace(/\/+$/, "");
  // 用户常把面板地址连同 /api 一起粘进来，这里统一去掉（sbm 的做法一致）。
  if (/\/api$/i.test(text)) {
    text = text.replace(/\/api$/i, "");
    text = text.replace(/\/+$/, "");
  }
  return text;
}

function headers(token) {
  const out = { accept: 'application/json' };
  if (token) out.authorization = 'Bearer ' + token;
  return out;
}

export async function request(base, token, method, path, body) {
  const init = { method, headers: headers(token), redirect: 'manual' };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  let current = base + path;
  let hops = 0;
  const safeMethods = new Set(['GET', 'HEAD', 'DELETE']);
  try {
    for (;;) {
      res = await fetch(current, { ...init, signal: AbortSignal.timeout(10000) });
      const status = res.status;
      if (![301, 302, 303, 307, 308].includes(status)) break;
      const location = res.headers.get('location');
      if (res.body && res.body.cancel) res.body.cancel();
      if (!location) throw new Error('后端返回 ' + status + ' 但没给 Location。');
      hops += 1;
      if (hops > 3) throw new Error('后端重定向了太多次，检查后端地址。');
      const next = new URL(location, current).toString();
      const from = new URL(current);
      const to = new URL(next);
      if (to.protocol === 'http:' && from.protocol === 'https:') {
        throw new Error('后端把 https 重定向到了 http，已拒绝，避免明文传令牌。');
      }
      if (to.origin !== from.origin) {
        throw new Error('后端把请求重定向到了另一个站点（' + to.origin + '），请把后端地址改成重定向后的地址。');
      }
      if (!safeMethods.has(method)) {
        throw new Error('后端地址会跳转（' + status + ' → ' + to.origin + to.pathname + '），请把后端地址填成跳转后的地址再试。');
      }
      current = next;
    }
  } catch (error) {
    throw new Error('连不上 Sub-Store（' + (error && error.message ? error.message : '网络错误') + '），检查后端地址与网络。');
  }
  const text = await res.text();
  if (text.length > MAX_BYTES) throw new Error('Sub-Store 响应过大。');
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('Sub-Store 返回的不是 JSON（HTTP ' + res.status + '），可能填的是前端网页地址。');
    }
  }
  if (data && data.status === 'failed') {
    const message = data.message || (data.error && data.error.message) || '未知错误';
    const error = new Error('Sub-Store 报错：' + message);
    error.status = res.status;
    error.payload = data;
    throw error;
  }
  if (!res.ok) {
    const error = new Error('Sub-Store 返回 HTTP ' + res.status + '（' + method + ' ' + path + '）');
    error.status = res.status;
    throw error;
  }
  return data;
}

export function createClient(settings = {}) {
  const base = normalizeBackend(settings.backendUrl);
  if (!base) return null;
  const token = String(settings.token || '').trim();
  return {
    base,
    async listNames() {
      const data = await request(base, token, 'GET', '/api/subs');
      const payload = data && data.data !== undefined ? data.data : {};
      const names = [];
      if (Array.isArray(payload)) {
        for (const item of payload) if (item && item.name) names.push(String(item.name));
      } else if (payload && typeof payload === 'object') {
        for (const [key, value] of Object.entries(payload)) {
          const name = value && value.name ? value.name : key;
          if (name) names.push(String(name));
        }
      }
      return names;
    },
    async get(name) {
      const data = await request(base, token, 'GET', '/api/sub/' + encodeURIComponent(name));
      return data && data.data ? data.data : null;
    },
    async create(name, content, extra = {}) {
      return request(base, token, 'POST', '/api/subs', { name, source: 'local', content, ...extra });
    },
    async update(name, patch) {
      return request(base, token, 'PATCH', '/api/sub/' + encodeURIComponent(name), patch);
    },
    async remove(name) {
      return request(base, token, 'DELETE', '/api/sub/' + encodeURIComponent(name));
    }
  };
}

// 同一个名字存在就更新内容，不存在就新建。老版本后端对不存在的 /api/sub/<name> 会返回 500，
// 所以这里先拉列表判断，避免拿 500 当「连不上」。
export async function upsertSubscription(client, name, content, extra = {}) {
  const names = await client.listNames();
  const exists = names.includes(name);
  if (exists) {
    await client.update(name, { name, content, ...extra });
    return { created: false, name };
  }
  try {
    await client.create(name, content, extra);
    return { created: true, name };
  } catch (error) {
    // 并发或老后端偶发重复键：退回 PATCH
    if (error && error.status === 400) {
      await client.update(name, { name, content, ...extra });
      return { created: false, name };
    }
    throw error;
  }
}

export async function removeSubscriptionIfExists(client, name) {
  const names = await client.listNames();
  if (!names.includes(name)) return false;
  await client.remove(name);
  return true;
}

export async function testBackend(settings = {}) {
  const client = createClient(settings);
  if (!client) throw new Error('Sub-Store 后端地址为空或不是 http(s) 地址。');
  const names = await client.listNames();
  return { base: client.base, count: names.length, names };
}
