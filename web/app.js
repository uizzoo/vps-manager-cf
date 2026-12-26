// vps-manager 前端：原生 JS，无构建。
const state = {
  vps: [],
  selected: null,
  detail: null,
  tab: 'deploy',
  meta: null,
  settings: null,
  parsed: null,
  deployLogs: {},
  deployStarting: new Set()
};

// 协议按展示顺序排列；端口分 TCP / UDP 两栏，按协议在各自分组里从左到右的顺序一一对应。
function orderedProtocols(protocols, selected) {
  return protocols.filter((item) => selected.has(item.id));
}
function orderText(protocols, selected, kind, ports) {
  const list = orderedProtocols(protocols, selected).filter((item) => item.kind === kind);
  if (!list.length) return '还没有选择 ' + kind.toUpperCase() + ' 协议。';
  const typed = Array.isArray(ports) ? ports : [];
  const text = '从左到右：' + list.map((item, index) => (index + 1) + '. ' + item.label + ' → ' + (typed[index] ? typed[index] : '自动')).join('，');
  return typed.length > list.length ? text + '（多出的端口不会使用）' : text;
}
function collectDeployPorts() {
  const tcp = parsePortsStrict(el('depTcp') ? el('depTcp').value : '');
  const udp = parsePortsStrict(el('depUdp') ? el('depUdp').value : '');
  for (const pair of [['TCP', tcp], ['UDP', udp]]) {
    const seen = new Set();
    const dupes = [];
    pair[1].forEach((port) => { if (seen.has(port)) dupes.push(port); seen.add(port); });
    if (dupes.length) throw new Error(pair[0] + ' 端口重复：' + Array.from(new Set(dupes)).join('、') + '。');
  }
  return { tcp, udp };
}

const el = (id) => document.getElementById(id);
const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

// 密码字段：默认 * 掩码，眼睛按钮切换显示/隐藏（SSH 密码、节点密码、令牌共用）。
const EYE_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
function pwInput(attrs, wrapStyle) {
  return '<span class="pw-wrap"' + (wrapStyle ? ' style="' + wrapStyle + '"' : '') + '>' +
    '<input type="password" autocomplete="off" ' + attrs + '>' +
    '<button type="button" class="pw-toggle" aria-label="显示密码" aria-pressed="false" title="显示/隐藏密码">' + EYE_SVG + '</button></span>';
}
document.addEventListener('click', (event) => {
  const btn = event.target.closest('.pw-toggle');
  if (!btn) return;
  const input = btn.parentElement.querySelector('input');
  if (!input) return;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.setAttribute('aria-pressed', String(show));
  btn.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
  btn.innerHTML = show ? EYE_OFF_SVG : EYE_SVG;
  input.focus();
});

function toast(message, bad) {
  const node = document.createElement('div');
  node.className = 'toast' + (bad ? ' bad' : '');
  node.textContent = message;
  document.body.appendChild(node);
  setTimeout(() => node.remove(), bad ? 6000 : 3200);
}

async function api(path, options = {}) {
  const init = { method: options.method || 'GET', headers: {}, credentials: 'same-origin' };
  if (options.body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const res = await fetch(path, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.status === 401 && !path.startsWith('/api/login')) {
    showLogin();
    throw new Error('需要登录。');
  }
  if (!res.ok || !data || data.ok === false) {
    throw new Error((data && data.error) || ('请求失败（HTTP ' + res.status + '）'));
  }
  return data;
}

function showLogin() {
  closeTerm();
  el('app').classList.add('hidden');
  el('login').classList.remove('hidden');
  setTimeout(() => el('password').focus(), 30);
}

function showApp() {
  el('login').classList.add('hidden');
  el('app').classList.remove('hidden');
}

async function refreshState() {
  const data = await api('/api/state');
  state.vps = data.vps;
  state.settings = data.settings;
  state.meta = data.meta;
  renderVpsList();
}

function statusOf(vps) {
  const map = { ok: ['ok', '在线'], deployed: ['deployed', '已部署'], error: ['error', '异常'], new: ['', '未部署'] };
  return map[vps.status] || ['', vps.status || '未部署'];
}

function renderVpsList() {
  const host = el('vpsList');
  if (!state.vps.length) {
    host.innerHTML = '<div class="muted" style="font-size:12px">还没有 VPS。</div>';
    return;
  }
  host.innerHTML = state.vps.map((vps) => {
    const [cls, label] = statusOf(vps);
    const active = state.selected === vps.id ? ' active' : '';
    return '<div class="vps-card' + active + '" data-vps="' + vps.id + '">' +
      '<div class="row"><span class="dot ' + cls + '"></span><span class="name grow">' + esc(vps.name || vps.host) + '</span></div>' +
      '<div class="host mono">' + esc(vps.host) + ':' + vps.sshPort + '</div>' +
      '<div class="meta"><span>' + esc(label) + '</span><span>' + vps.nodeCount + ' 节点</span></div>' +
      '</div>';
  }).join('');
  host.querySelectorAll('[data-vps]').forEach((node) => {
    node.onclick = () => selectVps(Number(node.dataset.vps));
  });
}

async function selectVps(id) {
  state.selected = id;
  state.tab = 'deploy';
  renderVpsList();
  await loadDetail();
}

async function loadDetail() {
  if (!state.selected) return;
  const data = await api('/api/vps/' + state.selected);
  state.detail = data;
  const latest = data.deployments && data.deployments[0];
  if (latest) {
    const entry = state.deployLogs[state.selected];
    if (!entry || entry.deploymentId !== latest.id) pollDeployLog(state.selected, latest.id, { notify: latest.status === 'running' });
    else if (entry.status === 'running' && !entry.done && !entry.timer) pollDeployLog(state.selected, latest.id, { notify: entry.notify });
  }
  renderContent();
}

function renderContent() {
  const box = el('content');
  const detail = state.detail;
  if (!detail) {
    box.innerHTML = '<div class="empty">左边选一台 VPS。</div>';
    return;
  }
  const vps = detail.vps;
  const tabs = [['deploy', '部署'], ['nodes', '节点'], ['files', '文件'], ['terminal', '终端'], ['info', '信息']];
  box.innerHTML =
    '<div class="row" style="margin-bottom:6px">' +
      '<div class="grow"><h2 style="margin:0;font-size:16px">' + esc(vps.name || vps.host) + '</h2>' +
      '<div class="muted mono" style="font-size:12px">' + esc(vps.sshUser) + '@' + esc(vps.host) + ':' + vps.sshPort + '</div></div>' +
      '<button class="btn small" id="btnTest">测试连接</button>' +
      '<button class="btn small" id="btnResync">重新同步</button>' +
    '</div>' +
    '<div class="tabs">' + tabs.map((pair) => '<button class="tab' + (state.tab === pair[0] ? ' active' : '') + '" data-tab="' + pair[0] + '">' + pair[1] + '</button>').join('') + '</div>' +
    '<div id="tabBody"></div>';
  box.querySelectorAll('[data-tab]').forEach((node) => {
    node.onclick = () => {
      state.tab = node.dataset.tab;
      renderContent();
    };
  });
  el('btnTest').onclick = async () => {
    try {
      const result = await api('/api/vps/' + vps.id + '/test', { method: 'POST' });
      toast(result.ok ? '连接成功' : '连接失败', !result.ok);
      if (!result.ok) toast(result.output || result.stderr || '无输出', true);
    } catch (error) {
      toast(error.message, true);
    }
  };
  el('btnResync').onclick = async () => {
    try {
      toast('正在从 VPS 读取节点…');
      const result = await api('/api/vps/' + vps.id + '/sync', { method: 'POST', body: {} });
      toast('已同步 ' + result.nodes.length + ' 个节点' + (result.pushed ? '，并更新 Sub-Store：' + result.pushed.name : ''));
      await loadDetail();
      await refreshState();
    } catch (error) {
      toast(error.message, true);
    }
  };
  renderTab();
}

function renderTab() {
  const body = el('tabBody');
  if (!body) return;
  // 切走终端标签（或切 VPS 后重渲染到别的标签）必须断开 WebSSH，别让 WS/xterm 在后台漏着。
  if (state.tab !== 'terminal') closeTerm();
  if (state.tab === 'deploy') renderDeploy(body);
  if (state.tab === 'nodes') renderNodes(body);
  if (state.tab === 'files') renderFiles(body);
  if (state.tab === 'terminal') renderTerminal(body);
  if (state.tab === 'info') renderInfo(body);
}

function renderDeploy(body) {
  const vps = state.detail.vps;
  const defaults = state.settings.defaults;
  const scripts = state.meta.scripts;
  const protocols = state.meta.protocols;
  const saved = vps.deployOptions && typeof vps.deployOptions === 'object' ? vps.deployOptions : {};
  const savedProtocols = Array.isArray(saved.protocols) && saved.protocols.length ? saved.protocols : [];
  const chosen = new Set(savedProtocols.length ? savedProtocols : (defaults.protocols.length ? defaults.protocols : state.meta.defaultProtocols));
  const script = saved.script && scripts.some((item) => item.id === saved.script) ? saved.script : (defaults.script || 'sbm');
  // 端口回填：优先「上次手填的」，没有再回填「上次实际分配到的」；TCP 与 UDP 各取各的，不互相顶替。
  const savedPorts = saved.ports && typeof saved.ports === 'object' ? saved.ports : {};
  const tcpList = Array.isArray(savedPorts.tcp) && savedPorts.tcp.length ? savedPorts.tcp : (Array.isArray(vps.portsTcp) ? vps.portsTcp : []);
  const udpList = Array.isArray(savedPorts.udp) && savedPorts.udp.length ? savedPorts.udp : (Array.isArray(vps.portsUdp) ? vps.portsUdp : []);
  const tcpValue = tcpList.join(',');
  const udpValue = udpList.join(',');
  let argoOn = saved.argoMode === 'quick' || saved.argoMode === 'token';

  const chipHtml = (list) => list.map((item) => '<span class="chip' + (chosen.has(item.id) ? ' on' : '') + '" data-proto="' + item.id + '">' + esc(item.label) + '</span>').join('');

  body.innerHTML =
    '<div class="card"><h3>部署脚本</h3>' +
    '<label class="field"><span>脚本</span><select id="depScript">' +
    scripts.map((item) => '<option value="' + item.id + '"' + (item.id === script ? ' selected' : '') + '>' + esc(item.label) + '</option>').join('') +
    '</select></label><div class="hint" id="scriptHint"></div></div>' +

    '<div class="card"><h3>协议</h3>' +
    '<div class="proto-groups">' +
    '<div class="proto-group" data-proto-group="tcp"><span class="proto-group-label">TCP</span><div class="chips">' + chipHtml(protocols.filter((item) => item.kind === 'tcp')) + '</div></div>' +
    '<div class="proto-group" data-proto-group="udp"><span class="proto-group-label">UDP</span><div class="chips">' + chipHtml(protocols.filter((item) => item.kind === 'udp')) + '</div></div>' +
    '<div class="proto-group" data-proto-group="argo"><span class="proto-group-label">Argo</span><div class="chips"><span class="chip' + (argoOn ? ' on' : '') + '" data-proto="argo">Argo 隧道</span></div></div>' +
    '</div>' +
    '<div class="hint" id="kernelHint" style="margin-top:8px"></div>' +
    '<div class="hint" style="margin-top:8px">点一下选中/取消。TCP、UDP、Argo 分开显示；端口按各块里协议从左到右的顺序对应。TCP 端口只用于 TCP 协议，UDP 端口只用于 UDP 协议，不能混用。</div>' +
    '<div class="port-inputs">' +
    '<label class="field"><span>TCP 端口</span><input type="text" id="depTcp" value="' + esc(tcpValue) + '" placeholder="例如 443,2053 或 10000-10010（按上面 TCP 协议从左到右）"></label>' +
    '<div class="hint port-order-hint" data-port-order="tcp"></div>' +
    '<label class="field"><span>UDP 端口</span><input type="text" id="depUdp" value="' + esc(udpValue) + '" placeholder="例如 8443,1001 或 20000-20010（按上面 UDP 协议从左到右）"></label>' +
    '<div class="hint port-order-hint" data-port-order="udp"></div>' +
    '</div>' +
    '<div class="hint">Argo 隧道固定走 443，不需要填端口；对应协议没有填端口时会自动随机补。</div>' +
    '</div>' +
    '<div class="card hidden" id="argoCard"><h3>Argo 隧道</h3>' +
    '<div class="grid-3">' +
    '<label class="field"><span>模式</span><select id="depArgoMode">' +
    '<option value="quick">临时隧道（quick，域名每次变）</option><option value="token">固定隧道（token）</option>' +
    '</select></label>' +
    '<label class="field"><span>隧道 token（固定隧道用）</span>' + pwInput('id="depArgoToken" placeholder="' + (saved.hasArgoToken ? '已保存，留空沿用' : 'eyJ...') + '"') + '</label>' +
    '<label class="field"><span>对外域名（固定隧道用）</span><input type="text" id="depArgoDomain" placeholder="argo.example.com"></label>' +
    '</div><label class="field"><span>Argo 节点传输</span><select id="depArgoTransport"><option value="ws">ws</option><option value="xhttp">xhttp</option></select></label></div>' +

    '<div class="card"><h3>节点参数</h3><div class="grid-3">' +
    '<label class="field"><span>节点名前缀</span><input type="text" id="depNodeName" value="' + esc(saved.nodeName || defaults.nodeNamePrefix || '') + '" placeholder="HK-01"></label>' +
    '<label class="field"><span>UUID（留空沿用/自动生成）</span><input type="text" id="depUuid" placeholder="' + (saved.hasUuid ? '已保存，留空沿用' : '留空自动生成') + '"></label>' +
    '<label class="field"><span>密码（留空沿用/自动生成）</span>' + pwInput('id="depPassword" placeholder="' + (saved.hasNodePassword ? '已保存，留空沿用' : '留空自动生成') + '"') + '</label>' +
    '</div></div>' +

    '<div class="card"><div class="row"><button class="btn primary" id="btnDeploy">开始部署</button>' +
    '<span class="hint" id="deployHint">部署会在 VPS 上下载脚本并跑一遍安装，过程实时输出到下面。</span></div>' +
    '<div class="log-head"><h3>SSH 执行日志</h3><span class="hint" id="deployLogState">等待开始</span></div>' +
    '<div class="pre log-box" id="deployLog"><span class="log-empty" id="deployLogEmpty">点上面的「开始部署」后，这里会实时显示 SSH 在这台 VPS 上的执行过程：连接 → 下载安装脚本 → 装依赖 → 建节点 → 上报 Sub-Store。</span></div></div>';

  const syncArgo = () => {
    const card = el('argoCard');
    if (card) card.classList.toggle('hidden', !argoOn);
    const chip = body.querySelector('[data-proto="argo"]');
    if (chip) chip.classList.toggle('on', argoOn);
    const mode = el('depArgoMode');
    if (mode) {
      const fixed = mode.value === 'token';
      el('depArgoToken').disabled = !fixed;
      el('depArgoDomain').disabled = !fixed;
    }
  };

  const syncHint = () => {
    const id = el('depScript').value;
    const meta = scripts.find((item) => item.id === id);
    el('scriptHint').textContent = meta ? meta.hint : '';
  };
  el('depScript').onchange = syncHint;
  syncHint();

  const selected = new Set(chosen);
  const syncOrder = () => {
    body.querySelectorAll('[data-port-order]').forEach((node) => {
      const kind = node.dataset.portOrder;
      const typed = parsePorts(el(kind === 'tcp' ? 'depTcp' : 'depUdp') ? el(kind === 'tcp' ? 'depTcp' : 'depUdp').value : '');
      node.textContent = orderText(protocols, selected, kind, typed);
    });
  };
  syncOrder();
  // 内核自动选（与服务端 selectKernel 同规则）：sing-box 优先，含 XHTTP 选 xray，
  // XHTTP 混 anytls/snell/ws 选 mihomo；无单内核全支持时提示冲突并禁用部署。
  const syncKernel = () => {
    const hint = el('kernelHint');
    const btn = el('btnDeploy');
    if (!hint) return;
    if (el('depScript').value !== 'sbm') {
      hint.textContent = '';
      if (btn) btn.disabled = false;
      return;
    }
    const kernels = state.meta.kernels || [];
    const transport = el('depArgoTransport') ? el('depArgoTransport').value : 'ws';
    const fits = kernels.filter((kernel) =>
      [...selected].every((id) => {
        const meta = protocols.find((item) => item.id === id);
        return meta && (meta.kernels || []).includes(kernel.id);
      }) && (!argoOn || (kernel.argoTransports || []).includes(transport))
    ).map((kernel) => kernel.id);
    const chosenKernel = ['singbox', 'xray', 'mihomo'].find((id) => fits.includes(id));
    if (chosenKernel) {
      const label = (kernels.find((kernel) => kernel.id === chosenKernel) || {}).label || chosenKernel;
      hint.textContent = '内核：' + label + '（按所选协议自动选择，一次部署只用一个内核）';
      if (btn) btn.disabled = false;
    } else {
      const parts = kernels.map((kernel) => {
        const unsupported = [...selected].filter((id) => {
          const meta = protocols.find((item) => item.id === id);
          return !meta || !(meta.kernels || []).includes(kernel.id);
        }).map((id) => (protocols.find((item) => item.id === id) || {}).label || id);
        if (argoOn && !(kernel.argoTransports || []).includes(transport)) unsupported.push('Argo ' + transport + ' 传输');
        return kernel.label + ' 不支持：' + unsupported.join('、');
      });
      hint.textContent = '没有单个内核能同时装下所选协议。' + parts.join('；') + '。请取消勾选冲突协议后重试。';
      if (btn) btn.disabled = true;
    }
  };
  syncKernel();
  body.querySelectorAll('[data-proto]').forEach((chip) => {
    chip.onclick = () => {
      const id = chip.dataset.proto;
      if (id === 'argo') {
        argoOn = !argoOn;
        syncArgo();
        syncKernel();
        return;
      }
      if (selected.has(id)) {
        selected.delete(id);
        chip.classList.remove('on');
      } else {
        selected.add(id);
        chip.classList.add('on');
      }
      syncOrder();
      syncKernel();
    };
  });

  if (el('depTcp')) el('depTcp').oninput = syncOrder;
  if (el('depUdp')) el('depUdp').oninput = syncOrder;

  el('depScript').onchange = () => { syncHint(); syncKernel(); };
  el('depArgoMode').onchange = syncArgo;
  if (el('depArgoTransport')) el('depArgoTransport').onchange = syncKernel;

  // 回填上次这台机器用过的部署参数（后端存在 vps.deployOptions）。
  const fill = (id, value) => {
    if (value == null || value === '') return;
    const node = el(id);
    if (node) node.value = value;
  };
  // 上次的端口按协议顺序回填：先按 TCP 协议数取前 n 个，再按 UDP 协议数取后 m 个。
  if (argoOn) fill('depArgoMode', saved.argoMode === 'token' ? 'token' : 'quick');
  fill('depArgoDomain', saved.argoDomain);
  fill('depArgoTransport', saved.argoTransport);
  syncOrder();
  syncArgo();
  syncKernel();
  renderDeployLog(vps.id);
  if (saved.savedAt) {
    const hint = el('deployHint');
    if (hint) hint.textContent = '已回填上次部署的参数（' + String(saved.savedAt).replace('T', ' ').replace('Z', ' UTC') + '），改完直接点开始部署。';
  }

  el('btnDeploy').onclick = async () => {
    const mode = argoOn ? el('depArgoMode').value : 'none';
    let ports;
    try {
      ports = collectDeployPorts();
    } catch (error) {
      toast(error.message, true);
      return;
    }
    const payload = {
      script: el('depScript').value,
      protocols: orderedProtocols(protocols, selected).map((item) => item.id),
      ports,
      argoMode: mode,
      argoToken: argoOn ? el('depArgoToken').value : '',
      argoDomain: argoOn ? el('depArgoDomain').value : '',
      argoTransport: el('depArgoTransport').value,
      nodeName: el('depNodeName').value,
      uuid: el('depUuid').value,
      password: el('depPassword').value
    };
    if (!payload.protocols.length) {
      toast('至少选一个节点协议（Argo 只是隧道，不能单独部署）。', true);
      return;
    }
    if (mode === 'token' && !String(payload.argoDomain).trim()) {
      toast('固定隧道要填对外域名（argo.example.com）。', true);
      return;
    }
    if (mode === 'token' && !String(payload.argoToken).trim() && !saved.hasArgoToken) {
      toast('固定隧道要填隧道 Token。', true);
      return;
    }
    if (state.deployStarting.has(vps.id)) return;
    state.deployStarting.add(vps.id);
    const deployBtn = el('btnDeploy');
    if (deployBtn) { deployBtn.disabled = true; deployBtn.textContent = '正在启动…'; }
    const box = el('deployLog');
    try {
      const result = await api('/api/vps/' + vps.id + '/deploy', { method: 'POST', body: payload });
      (result.warnings || []).forEach((text) => toast(text));
      state.deployStarting.delete(vps.id);
      pollDeployLog(vps.id, result.deploymentId, { notify: true });
      renderDeployLog(vps.id);
      try {
        await refreshState();
      } catch (error) {
        toast(error.message, true);
      }
      if (box && typeof box.scrollIntoView === 'function') box.scrollIntoView({ block: 'center' });
    } catch (error) {
      state.deployStarting.delete(vps.id);
      if (state.deployLogs[vps.id]) renderDeployLog(vps.id);
      else {
        const label = el('deployLogState');
        if (label) label.textContent = '启动失败';
      }
      toast(error.message, true);
    }
    const currentBtn = el('btnDeploy');
    if (currentBtn) { currentBtn.disabled = false; currentBtn.textContent = '开始部署'; }
  };
}

const MAX_PORT_RANGE = 4096;
function parsePortsStrict(text) {
  const out = [];
  const tokens = String(text || '').split(/[,，\s]+/).filter(Boolean);
  for (const token of tokens) {
    const range = token.match(/^(\d+)(?:[-–—~](\d+))$/);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2] === undefined ? range[1] : range[2]);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || start > end) {
        throw new Error('端口范围无效：' + token + '（端口需在 1-65535，且起始端口不能大于结束端口）');
      }
      if (end - start + 1 > MAX_PORT_RANGE) {
        throw new Error('端口范围过大：' + token + '（一次最多展开 ' + MAX_PORT_RANGE + ' 个端口）');
      }
      for (let port = start; port <= end; port += 1) out.push(port);
      continue;
    }
    if (!/^\d+$/.test(token)) {
      throw new Error('端口格式不正确：' + token + '（支持 443、443,8443 或 10000-10010）');
    }
    const port = Number(token);
    if (port < 1 || port > 65535) throw new Error('端口超出范围：' + token + '（端口需在 1-65535）');
    out.push(port);
  }
  return out;
}
function parsePorts(text) {
  try {
    return parsePortsStrict(text);
  } catch (error) {
    return [];
  }
}

function renderDeployLog(vpsId) {
  if (state.selected !== vpsId || state.tab !== 'deploy') return;
  const log = el('deployLog');
  const label = el('deployLogState');
  if (!log || !label) return;
  const entry = state.deployLogs[vpsId];
  if (!entry) {
    log.innerHTML = '<span class="log-empty" id="deployLogEmpty">点上面的「开始部署」后，这里会实时显示 SSH 在这台 VPS 上的执行过程：连接 → 下载安装脚本 → 装依赖 → 建节点 → 上报 Sub-Store。</span>';
    label.textContent = '等待开始';
    return;
  }
  let text = entry.text || '';
  if (entry.error && entry.status !== 'running' && !text.includes(entry.error)) {
    text += (text && !text.endsWith('\n') ? '\n' : '') + '# ' + entry.error + '\n';
  }
  log.textContent = text;
  log.scrollTop = log.scrollHeight;
  if (entry.status === 'running') label.textContent = entry.fails ? '日志读取中断，重试中…' : '输出中（实时）';
  else if (entry.status === 'ok') label.textContent = '部署完成';
  else if (entry.status === 'sync_error') label.textContent = '安装完成，同步失败';
  else label.textContent = '部署失败';
}

function stopVpsLog(vpsId) {
  const entry = state.deployLogs[vpsId];
  if (entry && entry.timer) clearTimeout(entry.timer);
  delete state.deployLogs[vpsId];
}

function pollDeployLog(vpsId, id, options = {}) {
  let entry = state.deployLogs[vpsId];
  if (entry && entry.deploymentId === id) {
    if (entry.done || entry.timer) return;
  } else {
    if (entry && entry.timer) clearTimeout(entry.timer);
    entry = { vpsId, deploymentId: id, offset: 0, text: '', status: 'running', exitCode: null, error: '', fails: 0, timer: null, done: false, notify: Boolean(options.notify) };
    state.deployLogs[vpsId] = entry;
  }
  const tick = async () => {
    entry.timer = null;
    if (state.deployLogs[vpsId] !== entry || entry.done) return;
    try {
      const data = await api('/api/deployments/' + id + '/log?after=' + entry.offset);
      if (state.deployLogs[vpsId] !== entry || entry.done) return;
      entry.fails = 0;
      if (data.text) {
        entry.text += data.text;
      }
      entry.offset = data.offset;
      entry.status = data.status || entry.status;
      entry.exitCode = data.exitCode;
      entry.error = data.error || '';
      renderDeployLog(vpsId);
      if (entry.status === 'running') {
        entry.timer = setTimeout(tick, 1200);
      } else {
        entry.done = true;
        const active = state.selected === vpsId;
        if (entry.notify && active) {
          if (entry.status === 'ok') toast('部署完成，切到「节点」就能看到链接');
          else if (entry.status === 'sync_error') toast('安装完成，但同步节点失败：' + (entry.error || '请检查日志'), true);
          else toast('部署失败' + (entry.exitCode == null ? '（远端没有返回退出码，看下面的日志）' : '（退出码 ' + entry.exitCode + '）') + (entry.error ? '：' + entry.error : ''), true);
        }
        try {
          await refreshState();
          if (state.selected === vpsId) await loadDetail();
        } catch (error) {
          toast(error.message, true);
        }
      }
    } catch (error) {
      if (state.deployLogs[vpsId] !== entry || entry.done) return;
      entry.fails = (entry.fails || 0) + 1;
      renderDeployLog(vpsId);
      if (entry.fails === 1 && entry.notify && state.selected === vpsId) toast('读取部署日志失败，正在自动重试：' + error.message, true);
      const delay = Math.min(15000, 1500 * Math.pow(2, Math.min(entry.fails - 1, 4)));
      entry.timer = setTimeout(tick, delay);
    }
  };
  tick();
}

function renderNodes(body) {
  const nodes = state.detail.nodes;
  if (!nodes.length) {
    body.innerHTML = '<div class="card"><h3>还没有节点</h3><div class="hint">先在上面部署一次，或者点右上角「重新同步」从 VPS 读取现有节点。</div></div>';
    return;
  }
  body.innerHTML = '<div class="card"><h3>已识别 ' + nodes.length + ' 个节点</h3>' +
    '<div class="list">' + nodes.map((node) =>
      '<div class="list-item">' +
        '<span class="tag">' + esc(node.proto) + '</span>' +
        '<span class="name" title="' + esc(node.uri) + '">' + esc(node.name || node.fingerprint) + '</span>' +
        '<span class="mono muted" style="font-size:12px">' + esc(node.host) + ':' + node.port + '</span>' +
        '<button class="btn small" data-copy="' + esc(node.uri) + '">复制</button>' +
      '</div>').join('') + '</div></div>' +
    '<div class="card"><h3>原始链接</h3><div class="pre">' + esc(nodes.map((node) => node.uri).join('\n')) + '</div></div>';
  body.querySelectorAll('[data-copy]').forEach((node) => {
    node.onclick = async () => {
      try {
        await navigator.clipboard.writeText(node.dataset.copy);
        toast('已复制链接');
      } catch {
        toast('复制失败，请手动选中', true);
      }
    };
  });
}

function renderFiles(body) {
  const vps = state.detail.vps;
  body.innerHTML =
    '<div class="card"><div class="row"><input type="text" id="filePath" class="grow" value="/etc/mihomo" placeholder="/etc/sing-box">' +
    '<button class="btn small" id="btnList">打开</button></div>' +
    '<div class="list" id="fileList" style="margin-top:10px"></div></div>' +
    '<div class="card hidden" id="fileEditor"><div class="row" style="margin-bottom:8px">' +
    '<span class="mono grow" id="fileEditorPath"></span>' +
    '<button class="btn small" id="btnSaveFile">保存</button>' +
    '<button class="btn small danger" id="btnDeleteFile">删除</button></div>' +
    '<textarea id="fileContent" class="mono" style="min-height:320px"></textarea></div>';

  const list = async (path) => {
    try {
      const data = await api('/api/vps/' + vps.id + '/files?path=' + encodeURIComponent(path));
      el('filePath').value = data.path;
      el('fileList').innerHTML = data.entries.map((entry) => {
        const icon = entry.dir ? '📁' : (entry.link ? '🔗' : '📄');
        const size = entry.dir ? '' : (entry.size + ' B');
        return '<div class="list-item" data-open="' + esc(entry.path) + '" data-dir="' + (entry.dir ? '1' : '0') + '">' +
          '<span>' + icon + '</span><span class="name">' + esc(entry.name) + '</span><span class="muted" style="font-size:12px">' + size + '</span></div>';
      }).join('') || '<div class="list-item muted">空目录</div>';
      el('fileList').querySelectorAll('[data-open]').forEach((row) => {
        row.onclick = () => {
          if (row.dataset.dir === '1') list(row.dataset.open);
          else openFile(row.dataset.open);
        };
      });
    } catch (error) {
      toast(error.message, true);
    }
  };

  const openFile = async (path) => {
    try {
      const data = await api('/api/vps/' + vps.id + '/file?path=' + encodeURIComponent(path));
      el('fileEditor').classList.remove('hidden');
      el('fileEditorPath').textContent = path;
      el('fileContent').value = data.content;
      el('fileEditor').dataset.path = path;
    } catch (error) {
      toast(error.message, true);
    }
  };

  el('btnList').onclick = () => list(el('filePath').value || '/');
  el('btnSaveFile').onclick = async () => {
    try {
      await api('/api/vps/' + vps.id + '/file', { method: 'PUT', body: { path: el('fileEditor').dataset.path, content: el('fileContent').value } });
      toast('已保存');
    } catch (error) {
      toast(error.message, true);
    }
  };
  el('btnDeleteFile').onclick = async () => {
    if (!confirm('确定删除 ' + el('fileEditor').dataset.path + ' ？')) return;
    try {
      await api('/api/vps/' + vps.id + '/file?path=' + encodeURIComponent(el('fileEditor').dataset.path), { method: 'DELETE' });
      toast('已删除');
      el('fileEditor').classList.add('hidden');
      list(el('filePath').value);
    } catch (error) {
      toast(error.message, true);
    }
  };
  list(el('filePath').value || '/');
}

function renderInfo(body) {
  const vps = state.detail.vps;
  body.innerHTML =
    '<div class="card"><h3>基本信息</h3><div class="grid-2">' +
    '<label class="field"><span>名称</span><input type="text" id="infoName" value="' + esc(vps.name) + '"></label>' +
    '<label class="field"><span>地址</span><input type="text" id="infoHost" value="' + esc(vps.host) + '"></label>' +
    '<label class="field"><span>SSH 端口</span><input type="number" id="infoPort" value="' + vps.sshPort + '"></label>' +
    '<label class="field"><span>用户名</span><input type="text" id="infoUser" value="' + esc(vps.sshUser) + '"></label>' +
     '<label class="field"><span>密码（留空保持原密码）</span>' + pwInput('id="infoPassword" value="" placeholder="留空保持原密码"') + '</label>' +
    '<label class="field"><span>TCP 端口</span><input type="text" id="infoTcp" placeholder="例如 443,8443 或 10000-10010" value="' + esc((vps.portsTcp || []).join(',')) + '"></label>' +
    '<label class="field"><span>UDP 端口</span><input type="text" id="infoUdp" placeholder="例如 8443,1001 或 20000-20010" value="' + esc((vps.portsUdp || []).join(',')) + '"></label>' +
    '</div>' +
    '<label class="field"><span>私钥（可选，留空用密码）</span><textarea id="infoKey" class="mono" style="min-height:90px" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea></label>' +
    '<label class="field"><span>备注</span><input type="text" id="infoNotes" value="' + esc(vps.notes) + '"></label>' +
    '<div class="hint">最近连接：' + esc(vps.lastSeenAt || '从未') + ' · 指纹：' + esc(vps.fingerprint || '未记录') + '</div>' +
    '<div class="row" style="margin-top:12px"><button class="btn primary" id="btnSaveInfo">保存</button>' +
    '<button class="btn danger" id="btnDeleteVps">删除这台 VPS</button></div></div>';

  el('btnSaveInfo').onclick = async () => {
    const patch = {
      name: el('infoName').value,
      host: el('infoHost').value,
      sshPort: Number(el('infoPort').value),
      sshUser: el('infoUser').value,
       // 接口不回传旧密码；只有用户主动填写新密码时才更新。
      notes: el('infoNotes').value,
      portsTcp: parsePorts(el('infoTcp').value),
      portsUdp: parsePorts(el('infoUdp').value)
    };
    const password = el('infoPassword').value;
    if (password) patch.password = password;
    const key = el('infoKey').value.trim();
    if (key) patch.privateKey = key;
    try {
      await api('/api/vps/' + vps.id, { method: 'PATCH', body: patch });
      toast('已保存');
      await loadDetail();
      await refreshState();
    } catch (error) {
      toast(error.message, true);
    }
  };
  el('btnDeleteVps').onclick = async () => {
    if (!confirm('删除后本机记录与节点都会消失，确定？')) return;
    try {
      const result = await api('/api/vps/' + vps.id, { method: 'DELETE' });
      stopVpsLog(vps.id);
      closeTerm();
      state.selected = null;
      state.detail = null;
      await refreshState();
      el('content').innerHTML = '<div class="empty">左边选一台 VPS。</div>';
      if (result.cleanupError) toast('本机已删除，但远端订阅清理失败：' + result.cleanupError, true);
      else toast('已删除');
    } catch (error) {
      toast(error.message, true);
    }
  };
}

const TERM_TIP = 'WebSSH 长连接：Durable Object 持有 PTY，vim/top/Ctrl+C 都能用；空闲 30 分钟自动断开。';
const XTERM_CDN = [
  { tag: 'link', rel: 'stylesheet', href: 'https://cdn.jsdelivr.net/npm/@xterm/xterm@5.5.0/css/xterm.css', integrity: 'sha384-8Xk9wy/gzEDUKrXtrmCFa2bBuK3BpjpDuL/p0SeKQX19Khl/M+lHOgD/CyYf7efP' },
  { tag: 'script', src: 'https://cdn.jsdelivr.net/npm/@xterm/xterm@5.5.0/lib/xterm.js', integrity: 'sha384-M169f14mRZOXm3hD/v2Ti0ThIT/RnAQagXA9nlE15yHAtrW19gdePJh/HaTzUOe/' },
  { tag: 'script', src: 'https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.10.0/lib/addon-fit.js', integrity: 'sha384-iF+jqbuti4XlB64clWgFWYEscb+UnSRv3VgVikGYZu+otNFnSHr7y7NcKfBnGizn' }
];
let xtermLoadPromise = null;
function loadXterm() {
  if (window.Terminal && window.FitAddon) return Promise.resolve(true);
  if (xtermLoadPromise) return xtermLoadPromise;
  xtermLoadPromise = (async () => {
    for (const item of XTERM_CDN) {
      // 已加载成功的别重复加：Terminal 在但 FitAddon 失败时，下次只补 FitAddon。
      if (item.src && item.src.includes('addon-fit') && window.FitAddon) continue;
      if (item.src && item.src.includes('/xterm.js') && window.Terminal) continue;
      if (item.tag === 'link' && document.querySelector('link[href="' + item.href + '"]')) continue;
      await new Promise((resolve, reject) => {
        const node = document.createElement(item.tag);
        if (item.tag === 'link') { node.rel = item.rel; node.href = item.href; }
        else node.src = item.src;
        node.integrity = item.integrity;
        node.crossOrigin = 'anonymous';
        node.onload = resolve;
        node.onerror = () => { node.remove(); reject(new Error('load failed')); };
        document.head.appendChild(node);
      });
    }
    return Boolean(window.Terminal);
  })().catch(() => false).then((ok) => {
    // 失败（含只缺 FitAddon）不能把 promise 永久缓存，否则之后永远退备用终端/无 fit。
    if (!ok || !window.FitAddon) xtermLoadPromise = null;
    return ok;
  });
  return xtermLoadPromise;
}

function closeTerm() {
  if (state.term && state.term.close) state.term.close();
  state.term = null;
}

function renderTerminal(body) {
  const vps = state.detail.vps;
  closeTerm();
  const term = (state.term = { ws: null, xterm: null, fit: null, pingTimer: null, observer: null, closed: false, connecting: false, generation: 0 });
  // 只拆连接与渲染资源，不置 closed：重连前先调它，避免旧 xterm/observer/pingTimer 泄漏叠加。
  term.disposeConnection = () => {
    if (term.pingTimer) { clearInterval(term.pingTimer); term.pingTimer = null; }
    if (term.observer) { term.observer.disconnect(); term.observer = null; }
    try { if (term.ws) term.ws.close(); } catch (e) {}
    term.ws = null;
    try { if (term.xterm) term.xterm.dispose(); } catch (e) {}
    term.xterm = null;
    term.fit = null;
  };
  term.close = () => {
    term.closed = true;
    term.generation += 1;
    term.connecting = false;
    term.disposeConnection();
  };

  body.innerHTML =
    '<div class="card"><div class="row">' +
    '<button class="btn primary small" id="btnConnect">连接 SSH</button>' +
    '<button class="btn small" id="btnDisconnect" disabled>断开</button>' +
    '<button class="btn small" id="btnClearTerm">清屏</button>' +
    '<span class="hint grow" id="connState">未连接</span></div>' +
    '<div class="hint" style="margin-top:6px">' + TERM_TIP + '</div>' +
    '<div class="term-host" id="termHost"></div>' +
    '<textarea class="term-fallback hidden" id="termFallback" readonly placeholder="xterm.js 加载失败时的备用终端：输出显示在这里，下面输入命令回车发送"></textarea>' +
    '<div class="row term-line hidden" id="termFallbackLine"><span class="prompt mono">$</span>' +
    '<input class="grow mono" id="cmdInput" placeholder="输入命令，回车发送（支持 Ctrl+C 按钮）" autocomplete="off">' +
    '<button class="btn small" id="btnCtrlC">Ctrl+C</button></div></div>';

  const label = () => el('connState');
  const send = (obj) => { if (term.ws && term.ws.readyState === 1) term.ws.send(JSON.stringify(obj)); };
  const writeOut = (text) => {
    if (term.xterm) term.xterm.write(text);
    const fb = el('termFallback');
    if (fb && !fb.classList.contains('hidden')) { fb.value += text; fb.scrollTop = fb.scrollHeight; }
  };
  const setConnected = (on, text) => {
    const connectBtn = el('btnConnect');
    const disconnectBtn = el('btnDisconnect');
    if (!connectBtn || !disconnectBtn) return;
    connectBtn.disabled = on;
    disconnectBtn.disabled = !on;
    connectBtn.textContent = text || (on ? '已连接' : '连接 SSH');
  };
  const stopPing = () => {
    if (term.pingTimer) { clearInterval(term.pingTimer); term.pingTimer = null; }
  };

  const connect = async () => {
    // 双击/连点防护：加载 xterm 与建 WS 期间按钮禁用且 connecting 占位，重复调用直接返回。
    if (term.connecting || (term.ws && term.ws.readyState <= 1)) return;
    term.connecting = true;
    term.closed = false;
    const generation = ++term.generation;
    term.disposeConnection();
    setConnected(true, '连接中…');
    try {
      if (label()) label().textContent = '正在加载终端…';
      const hasXterm = await loadXterm();
      // await 期间用户可能已断开/切标签/切 VPS：别再往已拆除的页面上建终端与 WS。
      if (term.closed || state.term !== term || generation !== term.generation) return;
      const host = el('termHost');
      if (!host) return;
      let cols = 80, rows = 24;
      if (hasXterm) {
        host.classList.remove('hidden');
        el('termFallback').classList.add('hidden');
        el('termFallbackLine').classList.add('hidden');
        term.xterm = new window.Terminal({ cursorBlink: true, fontSize: 13, theme: { background: '#0d1117' }, scrollback: 5000 });
        if (window.FitAddon) { term.fit = new window.FitAddon.FitAddon(); term.xterm.loadAddon(term.fit); }
        term.xterm.open(host);
        if (term.fit) { term.fit.fit(); cols = term.xterm.cols; rows = term.xterm.rows; }
        term.xterm.onData((data) => send({ type: 'input', data }));
        term.xterm.onResize((size) => send({ type: 'resize', cols: size.cols, rows: size.rows }));
        term.observer = new ResizeObserver(() => { if (term.fit) term.fit.fit(); });
        term.observer.observe(host);
      } else {
        host.classList.add('hidden');
        el('termFallback').classList.remove('hidden');
        el('termFallbackLine').classList.remove('hidden');
      }
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = proto + '//' + location.host + '/api/vps/' + vps.id + '/terminal/ws?cols=' + cols + '&rows=' + rows;
      const ws = new WebSocket(url);
      term.ws = ws;
      if (label()) label().textContent = '正在建立 SSH 连接…';
      ws.onmessage = (event) => {
        if (term.ws !== ws) return;
        let msg;
        try { msg = JSON.parse(event.data); } catch (e) { return; }
        if (msg.type === 'output') writeOut(msg.data);
        else if (msg.type === 'status') {
          if (label()) label().textContent = msg.message || msg.state;
          if (msg.state === 'connected') { setConnected(true); if (term.xterm) term.xterm.focus(); }
          if (msg.state === 'error' || msg.state === 'closed') { stopPing(); setConnected(false); }
        } else if (msg.type === 'exit') {
          if (label()) label().textContent = 'shell 已退出' + (msg.code == null ? '' : '（退出码 ' + msg.code + '）');
          stopPing();
          setConnected(false);
        }
      };
      ws.onclose = () => {
        if (term.ws === ws) term.ws = null;
        stopPing();
        setConnected(false);
        if (label() && !term.closed && state.term === term) label().textContent = '已断开';
      };
      ws.onerror = () => {
        stopPing();
        setConnected(false);
        if (label() && state.term === term) label().textContent = '连接出错（登录可能已过期，刷新页面再试）';
      };
      stopPing();
      term.pingTimer = setInterval(() => send({ type: 'ping' }), 25000);
    } catch (e) {
      stopPing();
      setConnected(false);
      if (label() && state.term === term) label().textContent = '连接失败：' + e.message;
    } finally {
      if (generation === term.generation) term.connecting = false;
      // WS 没建起来（加载期被取消/出错）时恢复按钮；WS 在途或已连上则保持禁用。
      if (!term.ws || term.ws.readyState > 1) setConnected(false);
    }
  };

  el('btnConnect').onclick = connect;
  el('btnDisconnect').onclick = () => { term.close(); setConnected(false); if (label()) label().textContent = '已断开'; };
  el('btnClearTerm').onclick = () => {
    if (term.xterm) term.xterm.clear();
    const fb = el('termFallback'); if (fb) fb.value = '';
  };
  el('cmdInput').onkeydown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      send({ type: 'input', data: el('cmdInput').value + '\r' });
      el('cmdInput').value = '';
    }
  };
  el('btnCtrlC').onclick = () => send({ type: 'input', data: '\x03' });
}

/* ---------- 弹窗 ---------- */

function closeModal() {
  el('modalHost').innerHTML = '';
}

function openModal(html) {
  el('modalHost').innerHTML = '<div class="modal-back"><div class="modal">' + html + '</div></div>';
  el('modalHost').querySelector('.modal-back').onclick = (event) => {
    if (event.target.classList.contains('modal-back')) closeModal();
  };
}

function openAddModal() {
  openModal(
    '<h2>添加 VPS</h2>' +
    '<label class="field"><span>粘贴服务器信息（自动识别 IP / SSH 端口 / 账号密码 / TCP UDP 端口）</span>' +
    '<textarea id="pasteText" style="min-height:120px" placeholder="1.2.3.4:2222 root 密码\nTCP 端口: 443,8443\nUDP 端口: 443"></textarea></label>' +
    '<div class="row"><button class="btn" id="btnParse">识别</button><span class="hint" id="parseHint"></span></div>' +
    '<div id="parsedBox" style="margin-top:12px"></div>' +
    '<div class="actions"><button class="btn" id="btnCancelAdd">关闭</button></div>'
  );
  el('btnCancelAdd').onclick = closeModal;
  el('btnParse').onclick = async () => {
    try {
      const data = await api('/api/parse', { method: 'POST', body: { text: el('pasteText').value } });
      renderParsed(data);
    } catch (error) {
      toast(error.message, true);
    }
  };
  el('btnParse').click();
}

function renderParsed(data) {
  const box = el('parsedBox');
  const hint = el('parseHint');
  hint.textContent = data.entries.length ? ('识别到 ' + data.entries.length + ' 台，TCP ' + data.ports.tcp.join(',') + ' / UDP ' + data.ports.udp.join(',')) : '没识别到服务器，手动填下面的字段。';
  const blank = [{ host: '', sshPort: 22, sshUser: 'root', password: '', note: '' }];
  const rows = data.entries.length ? data.entries : blank;
  box.innerHTML =
    '<div class="list">' + rows.map((entry, index) =>
      '<div class="list-item" data-row="' + index + '">' +
      '<input type="checkbox" data-pick checked style="width:auto">' +
      '<input type="text" data-field="name" value="' + esc(entry.note || '') + '" placeholder="备注" style="width:120px">' +
      '<input type="text" data-field="host" value="' + esc(entry.host || '') + '" placeholder="IP 或域名" style="flex:1;min-width:120px">' +
      '<input type="number" data-field="sshPort" value="' + (entry.sshPort || 22) + '" style="width:80px">' +
      '<input type="text" data-field="sshUser" value="' + esc(entry.sshUser || 'root') + '" style="width:80px">' +
      pwInput('data-field="password" value="' + esc(entry.password || '') + '" placeholder="密码"', 'width:140px') +
      '</div>'
    ).join('') + '</div>' +
    '<label class="field" style="margin-top:10px"><span>TCP 端口（逗号分隔或范围，如 10000-10010）</span><input type="text" id="addTcp" value="' + esc(data.ports.tcp.join(',')) + '"></label>' +
    '<label class="field"><span>UDP 端口（逗号分隔或范围，如 20000-20010）</span><input type="text" id="addUdp" value="' + esc(data.ports.udp.join(',')) + '"></label>' +
    '<div class="actions"><button class="btn primary" id="btnImport">导入选中</button></div>';
  el('btnImport').onclick = async () => {
    const tcp = parsePorts(el('addTcp').value);
    const udp = parsePorts(el('addUdp').value);
    const items = [...box.querySelectorAll('[data-row]')].filter((row) => row.querySelector('[data-pick]').checked);
    let created = 0;
    for (const row of items) {
      const value = (name) => row.querySelector('[data-field="' + name + '"]').value.trim();
      if (!value('host')) continue;
      try {
        await api('/api/vps', {
          method: 'POST',
          body: {
            name: value('name') || value('host'),
            host: value('host'),
            sshPort: Number(value('sshPort')) || 22,
            sshUser: value('sshUser') || 'root',
            password: value('password'),
            portsTcp: tcp,
            portsUdp: udp
          }
        });
        created += 1;
      } catch (error) {
        toast(value('host') + '：' + error.message, true);
      }
    }
    if (created) {
      toast('已添加 ' + created + ' 台');
      closeModal();
      await refreshState();
    }
  };
}

function openSettingsModal() {
  const s = state.settings;
  openModal(
    '<h2>设置</h2>' +
    '<div class="card" style="margin:0 0 12px"><h3>Sub-Store</h3>' +
    '<label class="field"><span>后端地址</span><input type="text" id="setBackend" value="' + esc(s.substore.backend) + '" placeholder="https://sub.example.com"></label>' +
    '<label class="field"><span>令牌（留空表示不修改）</span>' + pwInput('id="setToken" placeholder="' + (s.substore.hasToken ? '已保存' : '未设置') + '"') + '</label>' +
    '<div class="grid-3">' +
    '<label class="field"><span>上传方式</span><select id="setMode">' +
    '<option value="off"' + (s.substore.mode === 'off' ? ' selected' : '') + '>不上传</option>' +
    '<option value="shared"' + (s.substore.mode === 'shared' ? ' selected' : '') + '>共用订阅</option>' +
    '<option value="per-vps"' + (s.substore.mode === 'per-vps' ? ' selected' : '') + '>每台 VPS 一个订阅</option>' +
    '</select></label>' +
    '<label class="field"><span>共用订阅名</span><input type="text" id="setSharedName" value="' + esc(s.substore.sharedName) + '"></label>' +
    '<label class="field"><span>归组（可选）</span><input type="text" id="setCollection" value="' + esc(s.substore.collection) + '"></label>' +
    '</div><div class="row"><button class="btn small" id="btnTestSub">测试连接</button><span class="hint" id="testSubHint"></span></div></div>' +

    '<div class="card" style="margin:0 0 12px"><h3>部署默认值</h3>' +
    '<div class="grid-2">' +
    '<label class="field"><span>sbm 安装源</span><input type="text" id="setSbmBase" value="' + esc(s.defaults.sbmBase) + '"></label>' +
    '<label class="field"><span>fscarmen 脚本地址</span><input type="text" id="setFscarmen" value="' + esc(s.defaults.fscarmenUrl) + '"></label>' +
    '</div>' +
    '<label class="field"><span>节点名前缀（留空则用 VPS 名）</span><input type="text" id="setNodePrefix" value="' + esc(s.defaults.nodeNamePrefix) + '"></label>' +
    '<div class="grid-2">' +
    '<label class="field"><span>自动同步</span><select id="setAutoSync"><option value="1"' + (s.sync.autoSync ? ' selected' : '') + '>开启</option><option value="0"' + (s.sync.autoSync ? '' : ' selected') + '>关闭</option></select></label>' +
    '<label class="field"><span>同步间隔（秒，最快 60）</span><input type="number" min="60" id="setInterval" value="' + Math.round(s.sync.intervalMs / 1000) + '"></label>' +
    '</div></div>' +

    '<div class="actions"><button class="btn" id="btnPushAll">立即推送全部</button><button class="btn" id="btnCancelSet">关闭</button><button class="btn primary" id="btnSaveSet">保存</button></div>'
  );
  el('btnCancelSet').onclick = closeModal;
  el('btnSaveSet').onclick = async () => {
    const body = {
      substore: {
        backendUrl: el('setBackend').value.trim(),
        mode: el('setMode').value,
        sharedName: el('setSharedName').value.trim(),
        collection: el('setCollection').value.trim()
      },
      defaults: {
        sbmBase: el('setSbmBase').value.trim(),
        fscarmenUrl: el('setFscarmen').value.trim(),
        nodeNamePrefix: el('setNodePrefix').value.trim()
      },
      sync: {
        autoSync: el('setAutoSync').value === '1',
        intervalMs: Number(el('setInterval').value) * 1000
      }
    };
    const token = el('setToken').value.trim();
    if (token) body.substore.token = token;
    try {
      const result = await api('/api/settings', { method: 'PUT', body });
      state.settings = result.settings;
      toast('已保存');
      closeModal();
    } catch (error) {
      toast(error.message, true);
    }
  };
  el('btnTestSub').onclick = async () => {
    try {
      const result = await api('/api/substore/test', { method: 'POST', body: { backendUrl: el('setBackend').value.trim(), token: el('setToken').value.trim() } });
      el('testSubHint').textContent = '连接成功，现有 ' + result.count + ' 个订阅';
    } catch (error) {
      el('testSubHint').textContent = '失败：' + error.message;
    }
  };
  el('btnPushAll').onclick = async () => {
    try {
      const result = await api('/api/sync', { method: 'POST', body: {} });
      toast('已推送：' + JSON.stringify(result.pushed || result));
    } catch (error) {
      toast(error.message, true);
    }
  };
}

/* ---------- 启动 ---------- */

async function boot() {
  const session = await fetch('/api/session', { credentials: 'same-origin' }).then((res) => res.json()).catch(() => ({ ok: false }));
  if (!session.ok) {
    showLogin();
    return;
  }
  showApp();
  await refreshState();
}

el('loginForm').onsubmit = async (event) => {
  event.preventDefault();
  const error = el('loginError');
  error.classList.add('hidden');
  try {
    await api('/api/login', { method: 'POST', body: { password: el('password').value } });
    el('password').value = '';
    showApp();
    await refreshState();
  } catch (err) {
    error.textContent = err.message;
    error.classList.remove('hidden');
  }
};

el('btnLogout').onclick = async () => {
  try { await api('/api/logout', { method: 'POST', body: {} }); } catch { /* ignore */ }
  showLogin();
};
el('btnAddVps').onclick = openAddModal;
el('btnSettings').onclick = openSettingsModal;
el('btnSyncAll').onclick = async () => {
  try {
    toast('正在读取所有 VPS 的节点…');
    const result = await api('/api/sync', { method: 'POST', body: {} });
    toast('已推送');
    await refreshState();
    if (state.selected) await loadDetail();
  } catch (error) {
    toast(error.message, true);
  }
};

boot().catch(() => showLogin());
