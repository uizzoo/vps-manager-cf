// 把用户粘贴的文本解析成「可确认的 VPS 条目 + 端口建议」。
// 设计原则：宁可多给候选并标注可疑，也不静默丢数据；调用方（前端）总能改。

const IPV4 = /(?:\d{1,3}\.){3}\d{1,3}/g;
const LABEL_HOST = /(?:^|[\s,;|])(?:ip(?:\s*address)?|地址|主机|host|server)\s*[:：=]\s*([^\s,;|]+)/i;
const LABEL_PORT = /(?:^|[\s,;|])(?:ssh\s*port|port|端口|ssh端口)\s*[:：=]\s*(\d{2,5})/i;
const LABEL_USER = /(?:^|[\s,;|])(?:user(?:name)?|用户名|账号|account|登录名)\s*[:：=]\s*([A-Za-z0-9._-]+)/i;
const LABEL_PASS = /(?:^|[\s,;|])(?:pass(?:word)?|pwd|密码)\s*[:：=]\s*([^\s,;|]+)/i;

const KNOWN_USERS = ['root', 'ubuntu', 'debian', 'centos', 'alpine', 'admin', 'opc', 'ec2-user', 'rocky', 'fedora', 'oracle', 'cloud', 'test'];
const NOISE_WORDS = /^(tcp|udp|http|https|ssh|ss|端口|port|密码|password|用户名|user|root|ip|地址|主机|host|vps|服务器|节点|node)$/i;

// 端口标签：tcp/udp 分组
const PORT_GROUP = /(tcp|udp)\s*(?:端口|ports?)?\s*[:：=]\s*([0-9,\s\-~:，、]+)/gi;
const ANY_PORT_LABEL = /(?:端口|ports?)\s*[:：=]\s*([0-9,\s\-~:，、]+)/gi;

function expandPortList(raw) {
  const out = [];
  const parts = String(raw).split(/[,，、\s]+/).filter(Boolean);
  for (const part of parts) {
    const range = part.match(/^(\d{2,5})\s*[-~:]\s*(\d{2,5})$/);
    if (range) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      if (from >= 1 && to <= 65535 && from <= to && to - from <= 200) {
        for (let p = from; p <= to; p += 1) out.push(p);
      }
      continue;
    }
    const single = part.replace(/[^0-9]/g, '');
    if (!single) continue;
    const n = Number(single);
    if (n >= 1 && n <= 65535) out.push(n);
  }
  return out;
}

function isLikelyHost(value) {
  if (!value) return false;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)) return true;
  // 域名：至少一个点，允许字母数字与连字符；排除 schemeless URL 里常见的路径
  return /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}$/i.test(value);
}

function scorePasswordCandidate(token) {
  if (!token) return -1;
  if (NOISE_WORDS.test(token)) return -1;
  if (/^\d{1,5}$/.test(token)) return -1;
  if (isLikelyHost(token)) return -1;
  let score = 0;
  if (token.length >= 8) score += 3;
  else if (token.length >= 6) score += 2;
  else if (token.length >= 4) score += 1;
  if (/[A-Za-z]/.test(token) && /\d/.test(token)) score += 2;
  if (/[^A-Za-z0-9]/.test(token)) score += 2;
  if (/^[a-f0-9]{16,}$/i.test(token)) score += 1;
  // 纯地址、地址:端口、带 @ 的登录串都不是密码
  if (/^[\d.:\-]+$/.test(token)) return -1;
  if (/@/.test(token) && !/[!@#$%^&*]/.test(token.replace(/@/g, ''))) return -1;
  return score;
}

const BLOCK_SPLIT = /\n\s*\n|(?:\s*[-=]{3,}\s*)|(?:\n\s*#{2,}\s*)/;

function parseBlock(block) {
  const raw = block.replace(/\r/g, '').trim();
  if (!raw) return null;

  // 「TCP 端口: 443」「UDP 端口: 443」是业务端口，不是 SSH 端口 —— 先剥掉再取标签。
  const withoutServicePorts = raw
    .split('\n')
    .filter((line) => !/^\s*(?:tcp|udp)\s*(?:端口|ports?)?\s*[:：=]/i.test(line))
    .join('\n');

  const labelled = {
    host: (withoutServicePorts.match(LABEL_HOST) || [])[1] || '',
    port: (withoutServicePorts.match(LABEL_PORT) || [])[1] || '',
    user: (withoutServicePorts.match(LABEL_USER) || [])[1] || '',
    password: (withoutServicePorts.match(LABEL_PASS) || [])[1] || ''
  };

  const hosts = raw.match(IPV4) || [];
  let host = labelled.host && isLikelyHost(labelled.host) ? labelled.host : '';
  if (!host && hosts.length) host = hosts[0];
  if (!host) {
    // root@example.com -p 2222 这类
    const at = raw.match(/[A-Za-z0-9._-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,24})/);
    if (at && isLikelyHost(at[1])) host = at[1];
  }
  if (!host) {
    for (const token of raw.split(/[\s,;|]+/)) {
      const cleaned = token.replace(/^[a-z]+:\/\//i, '').replace(/[/:].*$/, '');
      if (cleaned !== token && isLikelyHost(cleaned)) { host = cleaned; break; }
      if (isLikelyHost(token)) { host = token; break; }
    }
  }
  if (!host) return null;

  // SSH 端口：显式标签 > ip:port 形式 > -p 2222 > 单独出现的 ssh 端口
  let sshPort = labelled.port ? Number(labelled.port) : 0;
  if (!sshPort) {
    const withPort = raw.match(new RegExp(host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*[:：]\\s*(\\d{2,5})'));
    if (withPort) sshPort = Number(withPort[1]);
  }
  if (!sshPort) {
    const dashP = raw.match(/(?:^|\s)-p\s*(\d{2,5})\b/);
    if (dashP) sshPort = Number(dashP[1]);
  }
  if (!sshPort) {
    const sshHint = raw.match(/ssh[^\n]*?\b(\d{2,5})\b/i);
    if (sshHint && Number(sshHint[1]) !== 22) sshPort = Number(sshHint[1]);
  }
  if (!sshPort || sshPort < 1 || sshPort > 65535) sshPort = 22;

  let user = labelled.user || '';
  if (!user) {
    const atUser = raw.match(/([A-Za-z][A-Za-z0-9._-]*)@/);
    if (atUser) user = atUser[1];
  }
  if (!user) {
    const tokens = raw.split(/[\s,;|]+/).map((t) => t.trim()).filter(Boolean);
    const known = tokens.find((t) => KNOWN_USERS.includes(t.toLowerCase()));
    if (known) user = known;
  }
  if (!user) user = 'root';

  let password = labelled.password || '';
  if (!password) {
    const tokens = raw
      .split(/[\s,;|]+/)
      .map((t) => t.replace(/^['"]|['"]$/g, '').trim())
      .filter(Boolean);
    const scored = tokens
      .map((token) => ({ token, score: scorePasswordCandidate(token) }))
      .filter((item) => item.score > 0 && item.token !== host && item.token !== user && !item.token.includes(host))
      .sort((a, b) => b.score - a.score);
    if (scored.length) password = scored[0].token;
  }

  let confidence = 'low';
  let score = 0;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) score += 2;
  if (labelled.host) score += 1;
  if (password) score += 2;
  if (labelled.password) score += 1;
  if (labelled.port || /[:：]\d{2,5}\b/.test(raw) || /\s-p\s*\d+/.test(raw)) score += 1;
  if (score >= 5) confidence = 'high';
  else if (score >= 3) confidence = 'medium';

  return {
    host,
    sshPort,
    sshUser: user,
    password,
    note: raw.split('\n')[0].slice(0, 120),
    confidence,
    source: raw.slice(0, 400)
  };
}

export function parseVpsText(text) {
  const input = String(text || '').replace(/\r\n/g, '\n');
  const warnings = [];
  const entries = [];
  const seen = new Set();

  const blocks = input.split(BLOCK_SPLIT);
  const push = (entry) => {
    if (!entry) return;
    const key = entry.host + ':' + entry.sshPort;
    if (seen.has(key)) {
      const existing = entries.find((item) => item.host + ':' + item.sshPort === key);
      if (existing && !existing.password && entry.password) Object.assign(existing, entry);
      return;
    }
    seen.add(key);
    entries.push(entry);
  };

  for (const block of blocks) {
    if (!block.trim()) continue;
    const parsed = parseBlock(block);
    if (parsed) {
      push(parsed);
      continue;
    }
    // 整块没解析出主机时，按行再试一次（表格、逐行罗列）
    const lines = block.split('\n').filter((line) => line.trim());
    if (lines.length > 1) {
      for (const line of lines) push(parseBlock(line));
    }
  }

  // 逐行兜底：很多人的粘贴是「IP:端口 用户名 密码」一行一台，块解析会被标签抢走，
  // 这里再把行级形态补一遍，已有的 host:port 不重复加。
  const LINE_VPS = /(\d{1,3}(?:\.\d{1,3}){3})\s*[:：]\s*(\d{2,5})\s+([A-Za-z][A-Za-z0-9._-]*)\s+([^\s,;|]+)/g;
  let lineMatch;
  LINE_VPS.lastIndex = 0;
  while ((lineMatch = LINE_VPS.exec(input)) !== null) {
    const host = lineMatch[1];
    const sshPort = Number(lineMatch[2]);
    const key = host + ':' + sshPort;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({
      host,
      sshPort,
      sshUser: lineMatch[3],
      password: lineMatch[4].replace(/^['"]|['"]$/g, ''),
      note: host + ':' + sshPort,
      confidence: 'high',
      source: lineMatch[0].slice(0, 200)
    });
  }

  const guarded = entries.filter((entry) => isLikelyHost(entry.host));
  if (entries.length > guarded.length) warnings.push('有 ' + (entries.length - guarded.length) + ' 条记录的主机名不像 IP 或域名，已丢弃，请手动核对。');
  if (!guarded.length) warnings.push('没有识别到 VPS。请至少给出一行包含 IP（或域名）和密码的内容。');
  for (const entry of guarded) {
    if (!entry.password) warnings.push(entry.host + ' 没有识别到密码，请手动填写或改用密钥登录。');
  }

  const tcp = new Set();
  const udp = new Set();
  const generic = new Set();
  let match;
  PORT_GROUP.lastIndex = 0;
  while ((match = PORT_GROUP.exec(input)) !== null) {
    const kind = match[1].toLowerCase();
    const list = expandPortList(match[2]);
    for (const port of list) (kind === 'tcp' ? tcp : udp).add(port);
  }
  ANY_PORT_LABEL.lastIndex = 0;
  while ((match = ANY_PORT_LABEL.exec(input)) !== null) {
    for (const port of expandPortList(match[1])) generic.add(port);
  }
  for (const port of generic) {
    if (!tcp.has(port) && !udp.has(port)) tcp.add(port);
  }

  const sshPorts = new Set(guarded.map((entry) => entry.sshPort));
  const filterPorts = (set) => [...set].filter((port) => !sshPorts.has(port)).sort((a, b) => a - b);

  return {
    entries: guarded,
    ports: { tcp: filterPorts(tcp), udp: filterPorts(udp) },
    warnings
  };
}

export function splitShareLinks(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(?:vless|vmess|trojan|hysteria2|hy2|tuic|anytls|socks5|ss|snell|ssr):\/\//i.test(trimmed) || /^[^=,]+\s*=\s*(?:snell|opensnell)\s*,/i.test(trimmed)) {
      out.push(trimmed);
    }
  }
  return out;
}

export function maybeDecodeBase64(text) {
  const compact = String(text || '').replace(/\s+/g, '');
  if (!compact) return '';
  if (!/^[A-Za-z0-9+/=_=-]+$/.test(compact)) return '';
  if (compact.length < 16 || compact.length % 4 !== 0) return '';
  try {
    const decoded = Buffer.from(compact, 'base64').toString('utf8');
    // 节点名可能是中文，不能只放行 ASCII（之前就是这里把订阅判成「不是 base64」）。
    // 只要求「没有控制字符」且能认出至少一个协议前缀。
    if (!/[\x00-\x08\x0e-\x1f]/.test(decoded) && /^(?:vless|vmess|trojan|hysteria2|hy2|tuic|anytls|socks5|snell|ss|ssr):\/\//m.test(decoded)) {
      return decoded;
    }
  } catch {
    return '';
  }
  return '';
}
