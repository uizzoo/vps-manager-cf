// 部署计划：把「脚本 + 协议 + 端口 + Argo」编译成一条可执行的远程命令，并负责把节点链接找回来。
import { maybeDecodeBase64, splitShareLinks } from './parser.mjs';

export const SCRIPTS = [
  {
    id: 'sbm',
    label: 'sbm（singbox-manager）',
    hint: '一次部署只用一个内核：sing-box（无 XHTTP）/ xray（XHTTP、hy2、tuic）/ mihomo（协议最全）；自带 Sub-Store 上报与链接导出。',
    protocols: ['vless-xhttp-reality', 'vless-reality', 'vless-ws-tls', 'anytls', 'hy2', 'tuic', 'snell'],
    defaultBase: 'https://raw.githubusercontent.com/uizzoo/singbox-manager/main',
    fallbackBase: 'https://dl.hand.cc.cd'
  },
  {
    id: 'fscarmen',
    label: 'fscarmen/sing-box 全家桶',
    hint: '协议最全（含 naive、ShadowTLS），但没有 XHTTP，vless+xhttp 会退化成 XTLS+reality；端口按 START_PORT 连续分配。',
    protocols: ['vless-xhttp-reality', 'vless-reality', 'vless-ws-tls', 'anytls', 'hy2', 'tuic', 'snell'],
    defaultBase: 'https://raw.githubusercontent.com/fscarmen/sing-box/main/sing-box.sh'
  }
];

// sbm 一次部署只用一个内核（KERNEL=singbox|xray|mihomo），协议支持矩阵：
// - sing-box 套：无 XHTTP（vxpt 是 VLESS+XUDP，不是 XHTTP）；
// - xray 套：xrpt=XHTTP、vlrt、hypt、tupt（hy2/tuic 走官方辅助核心），无 anytls/snell/ws 直连；
// - mihomo 套：以下协议全支持，走 MMB_PROTOCOLS/MMB_PORTS。
export const KERNELS = [
  { id: 'singbox', label: 'sing-box', argoTransports: ['ws'] },
  { id: 'xray', label: 'xray', argoTransports: ['xhttp', 'ws'] },
  { id: 'mihomo', label: 'mihomo', argoTransports: ['xhttp', 'ws'] }
];
export const PROTOCOLS = [
  { id: "vless-xhttp-reality", label: "VLESS + XHTTP + REALITY", kind: "tcp", defaultPort: 443, kernels: ['xray', 'mihomo'], env: { xray: "xrpt" }, fscarmen: "b" },
  { id: "vless-reality", label: "VLESS + REALITY (tcp)", kind: "tcp", defaultPort: 8443, kernels: ['singbox', 'xray', 'mihomo'], env: { singbox: "vlrt", xray: "vlrt" }, fscarmen: "b" },
  { id: "vless-ws-tls", label: "VLESS + WS + TLS", kind: "tcp", defaultPort: 2053, kernels: ['singbox', 'mihomo'], env: { singbox: "wspt" }, fscarmen: "i" },
  { id: "anytls", label: "AnyTLS", kind: "tcp", defaultPort: 8443, kernels: ['singbox', 'mihomo'], env: { singbox: "anypt" }, fscarmen: "l" },
  { id: "hy2", label: "Hysteria2", kind: "udp", defaultPort: 8443, kernels: ['singbox', 'xray', 'mihomo'], env: { singbox: "hypt", xray: "hypt" }, fscarmen: "c" },
  { id: "tuic", label: "TUIC v5", kind: "udp", defaultPort: 8443, kernels: ['singbox', 'xray', 'mihomo'], env: { singbox: "tupt", xray: "tupt" }, fscarmen: "d" },
  { id: "snell", label: "Snell v6", kind: "tcp", defaultPort: 1001, kernels: ['singbox', 'mihomo'], env: { singbox: "snpt" }, fscarmen: "n" }
];
export const DEFAULT_KERNEL = 'singbox';
export const DEFAULT_PROTOCOLS_BY_KERNEL = {
  singbox: ['anytls', 'hy2', 'tuic'],
  xray: ['vless-xhttp-reality', 'hy2', 'tuic'],
  mihomo: ['vless-xhttp-reality', 'anytls', 'hy2', 'tuic']
};
export const DEFAULT_PROTOCOLS = DEFAULT_PROTOCOLS_BY_KERNEL[DEFAULT_KERNEL];

// 自动选内核（无手动选择）：sing-box 能装优先 sing-box；含 XHTTP 且其余协议
// xray 都支持时选 xray（XHTTP 原生）；XHTTP 混 anytls/snell/ws 时只有 mihomo 全支持。
// Argo 传输 xhttp 同样排除 sing-box。无单内核全支持时返回 null，部署拦截并提示冲突。
export function selectKernel(protocolIds, argoMode = 'none', argoTransport = 'ws') {
  const fits = KERNELS.filter((kernel) =>
    protocolIds.every((id) => {
      const meta = PROTOCOLS.find((item) => item.id === id);
      return meta && meta.kernels.includes(kernel.id);
    }) && (argoMode === 'none' || kernel.argoTransports.includes(argoTransport))
  ).map((kernel) => kernel.id);
  for (const preferred of ['singbox', 'xray', 'mihomo']) {
    if (fits.includes(preferred)) return preferred;
  }
  return null;
}
export function kernelConflict(protocolIds, argoMode = 'none', argoTransport = 'ws') {
  if (selectKernel(protocolIds, argoMode, argoTransport)) return '';
  const parts = KERNELS.map((kernel) => {
    const unsupported = protocolIds.filter((id) => {
      const meta = PROTOCOLS.find((item) => item.id === id);
      return !meta || !meta.kernels.includes(kernel.id);
    }).map((id) => (PROTOCOLS.find((item) => item.id === id) || {}).label || id);
    if (argoMode !== 'none' && !kernel.argoTransports.includes(argoTransport)) unsupported.push('Argo ' + argoTransport + ' 传输');
    return kernel.label + ' 不支持：' + unsupported.join('、');
  });
  return '没有单个内核能同时装下所选协议（一次部署只用一个内核）。' + parts.join('；') + '。请取消勾选冲突协议后重试。';
}

export function shellQuote(value) {
  const text = String(value == null ? '' : value);
  if (text === '') return "''";
  return "'" + text.replace(/'/g, "'\\''") + "'";
}

export function randomPort(taken = new Set()) {
  for (let i = 0; i < 200; i += 1) {
    const port = 10000 + Math.floor(Math.random() * 50000);
    if (!taken.has(port)) return port;
  }
  throw new Error('找不到可用端口。');
}

function uniqueSuffix() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 10);
    }
  } catch {
    // 退回 Math.random（只用于临时文件名唯一化，不涉及安全用途）。
  }
  return Math.random().toString(36).slice(2, 12);
}

// 端口分配：TCP / UDP 各自按协议从左到右的顺序取对应栏位里的端口；不够就随机补。
// 同一数字可以分别出现在 TCP 与 UDP（两个独立通道），同通道内不重复。
export const MAX_PORT_RANGE = 4096;
export function normalizePortList(value) {
  const out = [];
  const items = Array.isArray(value) ? value : String(value == null ? '' : value).split(/[,，\s]+/);
  for (const raw of items) {
    const token = String(raw == null ? '' : raw).trim();
    if (!token) continue;
    const range = token.match(/^(\d+)(?:[-–—~](\d+))$/);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2] === undefined ? range[1] : range[2]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || start > end) continue;
      if (end - start + 1 > MAX_PORT_RANGE) continue;
      for (let port = start; port <= end; port += 1) out.push(port);
      continue;
    }
    if (!/^\d+$/.test(token)) continue;
    const port = Number(token);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) out.push(port);
  }
  return out;
}

export function assignPorts(protocolIds, ports = { tcp: [], udp: [] }) {
  const taken = { tcp: new Set(), udp: new Set() };
  const assigned = {};
  const pool = {
    tcp: normalizePortList(ports.tcp),
    udp: normalizePortList(ports.udp)
  };
  for (const id of protocolIds) {
    const meta = PROTOCOLS.find((item) => item.id === id);
    if (!meta) continue;
    const kind = meta.kind === 'udp' ? 'udp' : 'tcp';
    let port = 0;
    while (pool[kind].length) {
      const candidate = pool[kind].shift();
      if (!taken[kind].has(candidate)) { port = candidate; break; }
    }
    if (!port) port = randomPort(taken[kind]);
    taken[kind].add(port);
    assigned[id] = port;
  }
  return assigned;
}

// 把「协议 -> 已分配端口」按协议类型（tcp / udp）拆开：写回 vps.ports_tcp / ports_udp 用。
export function splitAssignedPorts(protocolIds, assigned) {
  const tcp = [];
  const udp = [];
  for (const id of Array.isArray(protocolIds) ? protocolIds : []) {
    const meta = PROTOCOLS.find((item) => item.id === id);
    const port = Number(assigned && assigned[id]);
    if (!meta || !Number.isFinite(port) || port <= 0) continue;
    (meta.kind === 'udp' ? udp : tcp).push(port);
  }
  return { tcp, udp };
}

export function normalizeOptions(input = {}) {
  const script = SCRIPTS.some((item) => item.id === input.script) ? input.script : 'sbm';
  const allowed = SCRIPTS.find((item) => item.id === script).protocols;
  let protocols = Array.isArray(input.protocols) ? input.protocols.filter((id) => allowed.includes(id)) : [];
  if (!protocols.length) protocols = DEFAULT_PROTOCOLS.filter((id) => allowed.includes(id));
  protocols = [...new Set(protocols)];
  const argoMode = ['none', 'quick', 'token'].includes(input.argoMode) ? input.argoMode : 'none';
  const argoTransport = ['xhttp', 'ws'].includes(input.argoTransport) ? input.argoTransport : 'ws';
  // 内核不手动选，按勾选协议自动选（见 selectKernel）；fscarmen 固定 sing-box。
  const kernel = script === 'sbm' ? selectKernel(protocols, argoMode, argoTransport) : 'singbox';
  const ports = input.ports && typeof input.ports === 'object' ? input.ports : {};
  return {
    script,
    kernel,
    protocols: [...new Set(protocols)],
    ports: {
      tcp: normalizePortList(ports.tcp),
      udp: normalizePortList(ports.udp)
    },
    argoMode,
    argoToken: String(input.argoToken || '').trim(),
    argoDomain: String(input.argoDomain || '').trim(),
    argoTransport,
    nodeName: String(input.nodeName || '').trim().slice(0, 60),
    uuid: String(input.uuid || '').trim(),
    password: String(input.password || '').trim(),
    startPort: Number(input.startPort) || 0
  };
}

const BOOTSTRAP_HEADER = [
  "#!/bin/sh",
  "# 由 vps-manager 生成：先补 DNS / curl / bash / tar，再用 bash 跑官方安装脚本。",
  "# 目标机可能是纯 busybox，连 bash、curl、DNS 都没有，所以这里全部用 POSIX sh。",
  "set -u",
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  "export PATH",
  "log() { printf \"[vpsm] %s\\n\" \"$*\"; }",
  "# 容器里 /etc/resolv.conf 经常是空文件，apk / curl 全都解析不了域名，先补一个能用的。",
  "ensure_dns() {",
  "  if [ -s /etc/resolv.conf ] && grep -q \"^nameserver\" /etc/resolv.conf 2>/dev/null; then return 0; fi",
  "  log \"目标机没有 DNS，临时写入 1.1.1.1 / 8.8.8.8（原文件备份为 /etc/resolv.conf.vpsm-bak）\"",
  "  [ -f /etc/resolv.conf ] && cp /etc/resolv.conf /etc/resolv.conf.vpsm-bak 2>/dev/null",
  "  printf \"nameserver 1.1.1.1\\nnameserver 8.8.8.8\\n\" > /etc/resolv.conf 2>/dev/null || log \"写不进 /etc/resolv.conf（不是 root？）\"",
  "}",
  "install_deps() {",
  "  if command -v apk >/dev/null 2>&1; then",
  "    apk update 2>&1 | tail -n 3",
  "    apk add --no-cache $need 2>&1 | tail -n 6",
  "  elif command -v apt-get >/dev/null 2>&1; then",
  "    DEBIAN_FRONTEND=noninteractive apt-get update -qq 2>&1 | tail -n 3",
  "    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $need 2>&1 | tail -n 6",
  "  elif command -v dnf >/dev/null 2>&1; then",
  "    dnf install -y $need 2>&1 | tail -n 6",
  "  elif command -v yum >/dev/null 2>&1; then",
  "    yum install -y $need 2>&1 | tail -n 6",
  "  elif command -v pacman >/dev/null 2>&1; then",
  "    pacman -Sy --noconfirm $need 2>&1 | tail -n 6",
  "  else",
  "    log \"没有可用的包管理器（apk/apt/dnf/yum/pacman 都没有）\"",
  "  fi",
  "}",
  "need=\"\"",
  "for c in curl bash tar gzip; do",
  "  command -v \"$c\" >/dev/null 2>&1 || need=\"$need $c\"",
  "done",
  "if [ -n \"$need\" ]; then",
  "  log \"安装依赖:$need\"",
  "fi",
  "ensure_dns",
  "if [ -n \"$need\" ]; then",
  "  install_deps",
  "fi",
  "missing=\"\"",
  "for c in curl bash tar gzip; do",
  "  command -v \"$c\" >/dev/null 2>&1 || missing=\"$missing $c\"",
  "done",
  "if [ -n \"$missing\" ]; then",
  "  log \"还缺依赖:$missing（自动安装没成功，日志见上面几行）\"",
  "  log \"手动装完再点一次部署：apk add --no-cache$missing / apt-get install -y$missing\"",
  "  exit 1",
  "fi",
  "log \"依赖就绪：$(bash --version 2>/dev/null | head -n1)\"",
  ""
].join("\n");

export function assertHttpsUrl(url, label) {
  let parsed;
  try { parsed = new URL(String(url || '')); } catch { throw new Error((label || '安装源') + '地址无效。'); }
  if (/[\s'"`$\\;|&<>()]/.test(String(url))) throw new Error((label || '安装源') + '地址含非法字符。');
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error((label || '安装源') + '必须是无凭据的 https 地址。');
  return parsed.toString();
}
const FETCH_SCRIPT = (url, dest, fallbackUrl) => [
  'log "下载安装脚本"',
  'if ! curl -fsSL --proto "=https" --proto-redir "=https" --connect-timeout 15 --max-time 180 ' + shellQuote(url) + ' -o ' + shellQuote(dest) + '; then',
  ...(fallbackUrl ? ['  log "主安装源下载失败，尝试备用源"', '  curl -fsSL --proto "=https" --proto-redir "=https" --connect-timeout 15 --max-time 180 ' + shellQuote(fallbackUrl) + ' -o ' + shellQuote(dest) + ' || { log ' + shellQuote('下载安装脚本失败，请检查安装源地址：' + url) + '; exit 1; }'] : ['  log ' + shellQuote('下载安装脚本失败，请检查安装源地址：' + url) + '; exit 1']),
  'fi',
  'head -c 2 ' + shellQuote(dest) + ' | grep -q "#!" || { log ' + shellQuote('下载到的不是脚本，请检查安装源地址：' + url) + '; exit 1; }',
].join("\n");

function buildSbmCommand(options, ctx) {
  // 一次部署只用一个内核，环境变量按套件下发，混用会进交互菜单或装错协议：
  // - singbox：vlrt/wspt/anypt/hypt/tupt/snpt（vxpt 是 XUDP，绝不能拿来装 XHTTP）；
  // - xray：xrpt=XHTTP、vlrt、hypt、tupt；
  // - mihomo：MMB_PROTOCOLS + MMB_PORTS + MMB_*。
  const kernel = options.kernel;
  const env = ["KERNEL=" + kernel];
  if (kernel === 'mihomo') {
    env.push("MMB_PROTOCOLS=" + shellQuote(options.protocols.join(',')));
    const ports = options.protocols.map((id) => id + '=' + ctx.assigned[id]);
    if (options.argoMode !== 'none') ports.push('vless-argo=' + String(ctx.argoPort || 8001));
    env.push("MMB_PORTS=" + shellQuote(ports.join(',')));
    if (options.protocols.includes('snell')) env.push("MMB_SNELL_VER=6");
    if (options.nodeName) env.push("MMB_NAME=" + shellQuote(options.nodeName));
    if (options.uuid) env.push("MMB_UUID=" + shellQuote(options.uuid));
    if (options.password) env.push("MMB_PASSWD=" + shellQuote(options.password));
    if (ctx.publicIp) env.push("MMB_SERVER_IP=" + shellQuote(ctx.publicIp));
    if (options.argoMode !== 'none') {
      env.push("MMB_ARGO_MODE=" + (options.argoMode === 'token' ? 'token' : 'quick'));
      env.push("MMB_ARGO_TRANSPORT=" + options.argoTransport);
      if (options.argoMode === 'token') {
        if (options.argoDomain) env.push("MMB_ARGO_DOMAIN=" + shellQuote(options.argoDomain));
        if (options.argoToken) env.push("MMB_ARGO_" + "TOKEN=" + shellQuote(options.argoToken));
      }
    }
  } else {
    for (const id of options.protocols) {
      const meta = PROTOCOLS.find((item) => item.id === id);
      env.push(meta.env[kernel] + "=" + ctx.assigned[id]);
      if (id === 'snell') env.push("sn_version=6");
    }
    if (options.nodeName) env.push("name=" + shellQuote(options.nodeName));
    if (options.uuid) env.push("uuid=" + shellQuote(options.uuid));
    if (options.password) env.push("passwd=" + shellQuote(options.password));
    if (ctx.publicIp) env.push("server_ip=" + shellQuote(ctx.publicIp));
    if (options.argoMode !== 'none') {
      env.push("argo=1", "argo_pt=" + String(ctx.argoPort || 8001));
      if (kernel === 'xray') {
        env.push("argo_transport=" + options.argoTransport);
        if (options.argoMode === 'token') {
          env.push("argo_mode=token");
          if (options.argoDomain) env.push("endpoint_domain=" + shellQuote(options.argoDomain));
          if (options.argoToken) env.push("argo_" + "token=" + shellQuote(options.argoToken));
        }
      } else if (options.argoMode === 'token') {
        if (options.argoDomain) env.push("agn=" + shellQuote(options.argoDomain));
        if (options.argoToken) env.push("agk=" + shellQuote(options.argoToken));
      }
    }
  }
  const remoteScript = '/tmp/vpsm-sbm-install-' + uniqueSuffix() + '.sh';
  const quotedScript = shellQuote(remoteScript);
  const steps = [
    BOOTSTRAP_HEADER,
    FETCH_SCRIPT(ctx.installUrl, remoteScript, ctx.fallbackUrl)
  ];
  // 单内核：安装前先清掉另外两套的旧节点。必须在安装前清，否则切内核时
  // 旧套件还占着同端口（如 hy2 8443），新内核会因端口冲突装失败。
  // 只在确有节点记录时 delall，新机空套件不误报。
  const clearDelall = (bin, baseDir, label) => {
    steps.push(
      'if command -v ' + bin + ' >/dev/null 2>&1 && grep -q \'"protocol"\' ' + baseDir + '/nodes.json 2>/dev/null; then',
      '  log ' + shellQuote('单内核部署：清除 ' + label + ' 套旧节点'),
      '  ' + bin + ' delall < /dev/null || { log ' + shellQuote(label + ' 旧节点清理失败') + '; exit 1; }',
      'fi'
    );
  };
  if (kernel !== 'singbox') clearDelall('sbm', '/usr/local/etc/singbox-manager', 'sing-box');
  if (kernel !== 'xray') clearDelall('xm', '/usr/local/etc/xray-manager', 'xray');
  if (kernel !== 'mihomo') {
    steps.push(
      'if command -v mmb >/dev/null 2>&1; then',
      '  for p in vless-reality vless-xhttp-reality vless-ws-tls vless-argo anytls hy2 tuic snell; do',
      '    printf "y\\n" | mmb rm "$p" >/dev/null 2>&1 || true',
      '  done',
      '  mmb argo stop >/dev/null 2>&1 || true',
      '  mmb service stop >/dev/null 2>&1 || true',
      'fi'
    );
  }
  steps.push(
    'log ' + shellQuote('运行 sbm 安装脚本（KERNEL=' + kernel + '，单内核覆盖安装）'),
    env.join(" ") + " bash " + quotedScript + " rep < /dev/null",
    "code=$?",
    'log "安装脚本退出码 $code"',
    '[ "$code" -eq 0 ] || exit $code'
  );
  if (kernel === 'mihomo') {
    // mihomo 的 mmb add 只覆盖勾选协议，未勾选的旧协议（含旧 Argo）要逐个删。
    const stale = PROTOCOLS.map((item) => item.id).filter((id) => !options.protocols.includes(id));
    if (options.argoMode === 'none') stale.push('vless-argo');
    if (stale.length) {
      steps.push(
        'for p in ' + stale.join(' ') + '; do printf "y\\n" | mmb rm "$p" >/dev/null 2>&1 || true; done',
        ...(options.argoMode === 'none' ? ['mmb argo stop >/dev/null 2>&1 || true'] : []),
        'mmb apply < /dev/null || true'
      );
    }
  }
  steps.push('exit 0');
  return steps.join("\n");
}

const FSCARMEN_PORT_VARS = {
  'vless-xhttp-reality': 'PORT_XTLS_REALITY',
  'vless-reality': 'PORT_XTLS_REALITY',
  'vless-ws-tls': 'PORT_VLESS_WS',
  anytls: 'PORT_ANYTLS',
  hy2: 'PORT_HYSTERIA2',
  tuic: 'PORT_TUIC',
  snell: 'PORT_SNELL'
};
function buildFscarmenCommand(options, ctx) {
  const letters = Array.from(new Set(options.protocols.map((id) => PROTOCOLS.find((item) => item.id === id).fscarmen))).join('');
  const args = [
    '--LANGUAGE=c',
    '--CHOOSE_PROTOCOLS=' + shellQuote(letters),
    '--START_PORT="$VPSM_START_PORT"',
    '--SUBSCRIBE=false'
  ];
  if (options.nodeName) args.push('--NODE_NAME_CONFIRM=' + shellQuote(options.nodeName));
  if (options.uuid) args.push('--UUID_CONFIRM=' + shellQuote(options.uuid));
  if (ctx.publicIp) args.push('--SERVER_IP=' + shellQuote(ctx.publicIp));
  if (options.argoMode !== 'none') {
    args.push('--ARGO=true');
    if (options.argoDomain) args.push('--ARGO_DOMAIN=' + shellQuote(options.argoDomain));
    if (options.argoMode === 'token' && options.argoToken) args.push('--ARGO_AUTH=' + shellQuote(options.argoToken));
  }
  // fscarmen 安装脚本支持预设各协议监听端口（PORT_* 非空时不再用 START_PORT 连续分配）。
  // 这些环境变量只作用于本次安装命令，不影响卸载命令。
  const portEnv = [];
  const seenVars = new Set();
  for (const id of options.protocols) {
    const portVar = FSCARMEN_PORT_VARS[id];
    if (!portVar || seenVars.has(portVar)) continue;
    seenVars.add(portVar);
    const port = ctx.assigned[id];
    if (port) portEnv.push(portVar + '=' + shellQuote(String(port)));
  }
  const reservedPorts = [...new Set(Object.values(ctx.assigned).map(Number).filter((port) => Number.isInteger(port) && port > 0))];
  const quietPortSetup = [
    'VPSM_RESERVED_PORTS=' + shellQuote(reservedPorts.join(' ')),
    'VPSM_PREFERRED_START=' + shellQuote(String(Number(ctx.startPort) > 0 ? Number(ctx.startPort) : 0)),
    'if ! command -v ss >/dev/null 2>&1; then log "找不到 ss，无法可靠检查端口占用"; exit 1; fi',
    'VPSM_USED_PORTS=$(ss -nltup 2>/dev/null) || { log "ss 端口检查失败，停止部署以免端口冲突"; exit 1; }',
    'vpsm_port_in_use() { printf "%s\\n" "$VPSM_USED_PORTS" | grep -qE "([[:space:]]|^)[^[:space:]]*:$1([[:space:]]|$)"; }',
    'vpsm_port_reserved() { case " $VPSM_RESERVED_PORTS " in *" $1 "*) return 0;; *) return 1;; esac; }',
    'vpsm_range_free() {',
    '  count="$1"; port="$2"; end=$((port+count))',
    '  while [ "$port" -lt "$end" ]; do',
    '    if vpsm_port_in_use "$port" || vpsm_port_reserved "$port"; then return 1; fi',
    '    port=$((port+1))',
    '  done',
    '  return 0',
    '}',
    'vpsm_find_range() {',
    '  count="$1"; base=10000; last=$((65520-count+1))',
    '  if [ "$VPSM_PREFERRED_START" -ge 100 ] && [ "$VPSM_PREFERRED_START" -le "$last" ] && vpsm_range_free "$count" "$VPSM_PREFERRED_START"; then printf "%s" "$VPSM_PREFERRED_START"; return 0; fi',
    '  while [ "$base" -le "$last" ]; do',
    '    if vpsm_range_free "$count" "$base"; then printf "%s" "$base"; return 0; fi',
    '    base=$((base+1))',
    '  done',
    '  return 1',
    '}',
    'VPSM_START_PORT=$(vpsm_find_range ' + String(letters.length) + ') || { log "找不到可用的 fscarmen 起始端口范围"; exit 1; }'
  ];
  if (options.argoMode !== 'none') {
    quietPortSetup.push(
      'port="$VPSM_START_PORT"; while [ "$port" -lt "$((VPSM_START_PORT+' + String(letters.length) + '))" ]; do VPSM_RESERVED_PORTS="$VPSM_RESERVED_PORTS $port"; port=$((port+1)); done',
      'VPSM_NGINX_PORT=$(vpsm_find_range 1) || { log "找不到可用的 Argo 本地端口"; exit 1; }'
    );
    portEnv.push('PORT_NGINX="$VPSM_NGINX_PORT"');
  }
  const remoteScript = '/tmp/vpsm-sb-install-' + uniqueSuffix() + '.sh';
  const quotedScript = shellQuote(remoteScript);
  return [
    BOOTSTRAP_HEADER,
    FETCH_SCRIPT(ctx.installUrl, remoteScript),
    'log "fscarmen: 先卸载旧安装（-u），再做覆盖安装"',
    'if [ -e /etc/sing-box ] || [ -s /etc/init.d/sing-box ] || [ -s /lib/systemd/system/sing-box.service ]; then',
    '  log "检测到已有 fscarmen 安装，先执行卸载（-u）"',
    '  bash ' + quotedScript + ' -u < /dev/null || true',
    '  sleep 1',
    'fi',
    ...quietPortSetup,
    portEnv.join(' ') + (portEnv.length ? ' ' : '') + 'bash ' + quotedScript + ' ' + args.join(' ') + ' < /dev/null',
    'code=$?',
    'log "安装脚本退出码 $code"',
    'exit $code'
  ].join('\n');
}

export function buildDeployPlan(machine, input = {}, settings = {}) {
  const options = normalizeOptions(input);
  // 没单独填节点名时用「前缀 + VPS 名」，脚本里就不会退化成随机名。
  if (!options.nodeName) {
    options.nodeName = String((settings.nodeNamePrefix || '') + (machine.name || machine.host || 'vps')).trim().slice(0, 60);
  }
  const script = SCRIPTS.find((item) => item.id === options.script);
  const assigned = assignPorts(options.protocols, options.ports);
  const portsUsed = Object.values(assigned);
  const startPort = options.startPort || (portsUsed.length ? Math.min(...portsUsed) : 10000);
  const sbmBase = String(settings.sbmBase || script.defaultBase).replace(/\/+$/, '');
  const installUrl = assertHttpsUrl(options.script === 'sbm' ? sbmBase + '/install.sh' : String(settings.fscarmenUrl || script.defaultBase), '安装源');
  const fallbackUrl = options.script === 'sbm' && sbmBase === script.defaultBase ? script.fallbackBase + '/install.sh' : '';
  const ctx = { assigned, startPort, installUrl, fallbackUrl, publicIp: settings.serverIp || machine.host || '' };
  if (options.script === 'sbm' && !options.kernel) {
    throw new Error(kernelConflict(options.protocols, options.argoMode, options.argoTransport));
  }
  const command = options.script === 'sbm' ? buildSbmCommand(options, ctx) : buildFscarmenCommand(options, ctx);
  const warnings = [];
  if (options.script === 'sbm') {
    const label = KERNELS.find((item) => item.id === options.kernel).label;
    warnings.push('已按所选协议自动选择 ' + label + ' 内核（一次部署只用一个内核）。');
  }
  if (options.script === 'fscarmen') {
    if (options.protocols.includes('vless-xhttp-reality') && options.protocols.includes('vless-reality')) warnings.push('fscarmen 只有一个 XTLS + reality 节点；同时选择 XHTTP + REALITY 与 REALITY 时只会生成一个 TCP reality 节点。');
    if (options.protocols.includes('vless-xhttp-reality')) {
      warnings.push('fscarmen 没有 XHTTP，vless+xhttp+reality 会退化成 XTLS + reality（TCP）。');
    }
  }
  if (options.argoMode === 'token' && (!options.argoToken || !options.argoDomain)) {
    throw new Error('固定隧道（Token 模式）需要同时填写隧道 Token 与对外域名。');
  }
  if (options.argoMode === 'quick') {
    warnings.push('临时隧道每次重启域名都会变，同步时本工具会自动更新订阅。');
  }
  return { options, assigned, startPort, command, warnings, installUrl, fallbackUrl };
}

// 节点身份：同一台 VPS 上的节点用「协议 + 地址 + 端口」认；域名出口（Argo/CDN/临时隧道）换域名后仍算同一个节点。
export function nodeFingerprint(parsed, vpsHost) {
  if (!parsed) return '';
  const host = String(parsed.host || '').toLowerCase();
  const isIp = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
  if (isIp && (!vpsHost || host === String(vpsHost).toLowerCase())) {
    return parsed.proto + '@' + host + ':' + parsed.port;
  }
  return parsed.proto + '@external:' + parsed.port;
}

export function linksToNodes(links, vpsHost) {
  // 先把链接解析出来，再按基础指纹分组：同一指纹但主机名不同（比如 Argo 隧道 + CDN 回源都落在 443），
  // 就把主机名拼进指纹，避免两个节点互相覆盖；只有一个主机名时保持基础指纹，临时隧道换域名仍算同一节点。
  const parsedList = [];
  for (const uri of links) {
    let parsed;
    try {
      parsed = parseShareLink(uri);
    } catch {
      // 单条链接损坏时跳过，不能让同一 VPS 的其它节点全部同步失败。
      continue;
    }
    if (!parsed || !String(parsed.host || '').trim()) continue;
    const parsedPort = Number(parsed.port);
    if (!Number.isFinite(parsedPort) || parsedPort <= 0 || parsedPort > 65535) continue;
    parsed.port = parsedPort;
    const base = nodeFingerprint(parsed, vpsHost);
    if (!base) continue;
    parsedList.push({ parsed, uri, base });
  }
  const hostByBase = new Map();
  for (const item of parsedList) {
    const host = String(item.parsed.host || '').toLowerCase();
    if (!hostByBase.has(item.base)) hostByBase.set(item.base, new Set());
    hostByBase.get(item.base).add(host);
  }
  const nodes = [];
  const seen = new Set();
  for (const item of parsedList) {
    const hosts = hostByBase.get(item.base);
    let fingerprint = item.base;
    if (hosts && hosts.size > 1) fingerprint = item.base + '@' + String(item.parsed.host || '').toLowerCase();
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    nodes.push({ ...item.parsed, uri: item.uri, fingerprint });
  }
  return nodes;
}

export const LINKS_COMMANDS = {
  // sbm 的 sbm sub 输出 base64（每行一条链接），extractLinks 会自动解码；
  // grep 只是兜底：目录不存在时它会返回 2，所以整段最后强制 exit 0，退出码只代表「脚本能跑完」。
  sbm: [
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH',
    'if command -v sbm >/dev/null 2>&1; then sbm sub 2>/dev/null || true; fi',
    'if command -v xm >/dev/null 2>&1; then xm sub 2>/dev/null || true; fi',
    'if command -v mmb >/dev/null 2>&1; then mmb link 2>/dev/null || true; fi',
    'grep -rhoE "(vless|vmess|trojan|hysteria2|tuic|anytls|snell|socks5)://[^ <>"]+" /usr/local/etc /etc/sing-box 2>/dev/null | sort -u || true',
    'exit 0'
  ].join("\n"),
  fscarmen: [
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH',
    'if [ -s /etc/sing-box/subscribe/throne ]; then cat /etc/sing-box/subscribe/throne 2>/dev/null; else grep -rhoE "(vless|vmess|trojan|hysteria2|tuic|anytls|snell|socks5)://[^ <>"]+" /etc/sing-box /usr/local/etc/sing-box 2>/dev/null || true; fi',
    'exit 0'
  ].join("\n")
};

export function extractLinks(rawText) {
  const text = String(rawText || '');
  const seen = new Set();
  const out = [];
  const add = (items) => {
    for (const uri of items || []) {
      if (seen.has(uri)) continue;
      seen.add(uri);
      out.push(uri);
    }
  };
  // 先取明文，再逐行尝试 base64；这样 Throne base64 与 grep 兜底输出混合时也不会丢订阅。
  add(splitShareLinks(text));
  const candidates = [text, ...text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)];
  for (const candidate of candidates) {
    const decoded = maybeDecodeBase64(candidate);
    if (decoded) add(splitShareLinks(decoded));
  }
  return out;
}

export function parseShareLink(uri) {
  const text = String(uri || '').trim();
  if (!text) return null;
  if (/^vmess:\/\//i.test(text)) {
    try {
      const payload = JSON.parse(Buffer.from(text.slice(8), 'base64').toString('utf8'));
      const host = String(payload.add || '').trim();
      const port = Number(payload.port);
      if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
      return { proto: 'vmess', host, port, name: payload.ps || payload.remark || '', transport: payload.net || 'tcp' };
    } catch {
      return null;
    }
  }
  const proxied = text.match(/^([^=,]+?)\s*=\s*(?:snell|opensnell)\s*,\s*([^,]+?)\s*,\s*(\d+)/i);
  if (proxied) {
    return { proto: 'snell', host: proxied[2].trim(), port: Number(proxied[3]) || 0, name: proxied[1].trim(), transport: 'tcp' };
  }
  const match = text.match(/^([a-z0-9]+):\/\/(?:[^@/]*@)?([^/?#:]+|\[[^\]]+\])(?::(\d+))?([^#]*)(?:#(.*))?$/i);
  if (!match) return null;
  const scheme = match[1].toLowerCase();
  const proto = scheme === 'hysteria2' || scheme === 'hy2' ? 'hy2' : scheme;
  const query = match[4] || '';
  const transportMatch = query.match(/[?&]type=([a-z]+)/i);
  let name = '';
  if (match[5]) {
    try {
      name = decodeURIComponent(match[5].replace(/\+/g, ' '));
    } catch {
      name = match[5];
    }
  }
  return {
    proto,
    host: match[2].replace(/^\[|\]$/g, ''),
    port: Number(match[3]) || 0,
    name,
    transport: transportMatch ? transportMatch[1].toLowerCase() : 'tcp'
  };
}
