import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { assignPorts, buildDeployPlan, extractLinks, kernelConflict, LINKS_COMMANDS, linksToNodes, normalizeOptions, normalizePortList, PROTOCOLS, selectKernel, splitAssignedPorts } from "../src/deploy.mjs";

// sbm 的 sbm sub 就是 base64，节点名是中文——守住「中文名不能把订阅判成非 base64」这个回归。
const B64 = "YW55dGxzOi8vNmY4NWMyMjg4NTlmNzZhMkAxMDguMTg2LjIwMi40NDoxOTg3OD9pbnNlY3VyZT0xJnNlY3VyaXR5PXRscyZzbmk9d3d3LmFwcGxlLmNvbSZ0eXBlPXRjcCZoZWFkZXJUeXBlPW5vbmUjdm1uZXQt5Y2X5p6BLUFueVRMUwpoeXN0ZXJpYTI6Ly8wNzU4OWY5YTA5YTFlODNlQDEwOC4xODYuMjAyLjQ0OjE5ODc5P3NuaT13d3cuYXBwbGUuY29tI3ZtbmV0LeWNl+aegS1IWTIK";

test("extractLinks 能解开带中文节点名的 base64 订阅", () => {
  const links = extractLinks(B64);
  assert.equal(links.length, 2);
  assert.match(links[0], /^anytls:\/\//);
  assert.match(links[1], /^hysteria2:\/\//);
});

test("extractLinks 支持 base64 订阅与明文兜底混合输出", () => {
  const links = extractLinks(B64 + "\nvless://fallback.example:443#fallback");
  assert.equal(links.length, 3);
  assert.ok(links.some((link) => link.startsWith("anytls://")));
  assert.ok(links.some((link) => link.startsWith("vless://fallback.example:443")));
});

test("sbm 自动选内核：xhttp+hy2 走 xray（xrpt），绝不用 vxpt 冒充 XHTTP", () => {
  const plan = buildDeployPlan(
    { host: "1.2.3.4", name: "南极" },
    { script: "sbm", protocols: ["vless-xhttp-reality", "hy2"], ports: { tcp: [19877], udp: [19879] }, argoMode: "quick", argoTransport: "ws", nodeName: "vmnet-南极" },
    {}
  );
  assert.equal(plan.options.kernel, "xray");
  assert.match(plan.command, /KERNEL=xray xrpt=19877 hypt=19879/);
  assert.equal(plan.command.indexOf("vxpt="), -1);
  assert.ok(plan.command.indexOf("name='vmnet-南极'") >= 0);
  assert.match(plan.command, /bash '\/tmp\/vpsm-sbm-install-[a-z0-9]+\.sh' rep < \/dev\/null/);
  assert.equal(plan.command.indexOf(" ins "), -1);
  assert.equal(plan.command.indexOf("MMB_"), -1);
  // 单内核：清 sing-box / mihomo 旧节点，且必须在安装前清（旧套件占同端口会让新装失败）
  assert.match(plan.command, /sbm delall/);
  assert.match(plan.command, /mmb rm/);
  assert.match(plan.command, /vless-argo/);
  assert.match(plan.command, /mmb service stop/);
  assert.ok(plan.command.indexOf("sbm delall") < plan.command.indexOf("KERNEL=xray"), "清理旧套件应在安装前");
  assert.ok(plan.command.indexOf("mmb service stop") < plan.command.indexOf("KERNEL=xray"), "停 mihomo 应在安装前");
});

test("sbm 自动选内核矩阵：sing-box 优先，xhttp 混 anytls/snell 走 mihomo", () => {
  assert.equal(selectKernel(["anytls", "hy2", "tuic", "snell", "vless-ws-tls", "vless-reality"]), "singbox");
  assert.equal(selectKernel(["vless-xhttp-reality", "vless-reality", "hy2", "tuic"]), "xray");
  assert.equal(selectKernel(["vless-xhttp-reality", "anytls"]), "mihomo");
  assert.equal(selectKernel(["vless-xhttp-reality", "snell"]), "mihomo");
  assert.equal(selectKernel(["vless-xhttp-reality", "vless-ws-tls"]), "mihomo");
  // Argo xhttp 传输排除 sing-box
  assert.equal(selectKernel(["hy2"], "quick", "xhttp"), "xray");
  assert.equal(selectKernel(["anytls"], "quick", "xhttp"), "mihomo");
  assert.equal(selectKernel(["anytls"], "quick", "ws"), "singbox");
  const plan = buildDeployPlan({ host: "1.2.3.4", name: "x" }, { script: "sbm", protocols: ["vless-xhttp-reality", "anytls"], ports: { tcp: [443, 8443] } }, {});
  assert.equal(plan.options.kernel, "mihomo");
  assert.match(plan.command, /KERNEL=mihomo MMB_PROTOCOLS='vless-xhttp-reality,anytls'/);
  assert.match(plan.command, /MMB_PORTS='vless-xhttp-reality=443,anytls=8443'/);
  const sing = buildDeployPlan({ host: "1.2.3.4", name: "x" }, { script: "sbm", protocols: ["anytls", "snell"], ports: { tcp: [8443, 1001] } }, {});
  assert.equal(sing.options.kernel, "singbox");
  assert.match(sing.command, /KERNEL=singbox anypt=8443 snpt=1001 sn_version=6/);
});

test("无单内核全支持时冲突提示列明各内核不支持项", () => {
  const msg = kernelConflict(["no-such-proto"]);
  assert.match(msg, /没有单个内核/);
  assert.match(msg, /sing-box 不支持/);
  assert.match(msg, /取消勾选/);
});

test("fscarmen 覆盖安装：检测到旧安装先 -u 卸载，再正常安装", () => {
  const plan = buildDeployPlan(
    { host: "1.2.3.4", name: "南极" },
    { script: "fscarmen", protocols: ["vless-xhttp-reality", "hy2"], ports: { tcp: [19877], udp: [19879] }, argoMode: "none", nodeName: "vmnet-南极" },
    {}
  );
  assert.match(plan.command, /PORT_XTLS_REALITY='19877'/);
  assert.match(plan.command, /PORT_HYSTERIA2='19879'/);
  assert.match(plan.command, /--CHOOSE_PROTOCOLS='bc'/);
  assert.match(plan.command, /-e \/etc\/sing-box \]/);
  assert.match(plan.command, /-s \/etc\/init\.d\/sing-box \]/);
  assert.match(plan.command, /bash '\/tmp\/vpsm-sb-install-[a-z0-9]+\.sh' -u < \/dev\/null \|\| true/);
  assert.match(plan.command, /bash '\/tmp\/vpsm-sb-install-[a-z0-9]+\.sh' --LANGUAGE=c/);
  const paths = [...plan.command.matchAll(/\/tmp\/vpsm-sb-install-[a-z0-9]+\.sh/g)].map((match) => match[0]);
  assert.ok(paths.length >= 3);
  assert.equal(new Set(paths).size, 1, "卸载与安装必须使用同一份下载脚本");
  assert.ok(plan.command.includes("VPSM_START_PORT=$(vpsm_find_range 2)"));
  assert.ok(plan.command.includes('--START_PORT="$VPSM_START_PORT"'));
  assert.ok(plan.command.includes('VPSM_PREFERRED_START='));
  assert.match(plan.command, /command -v ss/);
  assert.match(plan.command, /VPSM_USED_PORTS=\$\(ss -nltup 2>\/dev\/null\) \|\| \{/);
});

test("fscarmen 固定隧道必须同时提供 Token 与域名", () => {
  const machine = { host: "1.2.3.4", name: "南极" };
  assert.throws(() => buildDeployPlan(machine, { script: "fscarmen", argoMode: "token", argoToken: "tok" }), /隧道 Token 与对外域名/);
  assert.throws(() => buildDeployPlan(machine, { script: "fscarmen", argoMode: "token", argoDomain: "example.com" }), /隧道 Token 与对外域名/);
  const plan = buildDeployPlan(machine, { script: "fscarmen", argoMode: "token", argoToken: "tok", argoDomain: "example.com", protocols: ["anytls", "hy2"] });
  assert.match(plan.command, /--ARGO_AUTH='tok'/);
  assert.match(plan.command, /PORT_NGINX="\$VPSM_NGINX_PORT"/);
});

test("fscarmen 端口查找会跳过已占用/已分配端口，并为 Argo 再留独立端口", () => {
  const plan = buildDeployPlan(
    { host: "1.2.3.4", name: "南极" },
    { script: "fscarmen", protocols: ["anytls", "hy2"], ports: { tcp: [10002], udp: [19879] }, startPort: 10000, argoMode: "quick" }
  );
  const match = plan.command.match(/VPSM_RESERVED_PORTS=[\s\S]*?VPSM_NGINX_PORT=\$\(vpsm_find_range 1\)[^\n]*/);
  assert.ok(match, "命令里应包含端口查找段");
  const script = [
    "log() { :; }",
    "ss() {",
    "  printf '%s\\n' \"tcp LISTEN 0 4096 0.0.0.0:10000 0.0.0.0:*\" \"tcp LISTEN 0 4096 [::]:10001 [::]:*\" \"udp UNCONN 0 0 0.0.0.0:19879 0.0.0.0:*\"",
    "}",
    match[0],
    "printf \"%s %s\\n\" \"$VPSM_START_PORT\" \"$VPSM_NGINX_PORT\""
  ].join("\n");
  const out = execFileSync("sh", ["-c", script], { encoding: "utf8" }).trim();
  assert.equal(out, "10003 10005");
});

test("损坏的 vmess 链接被跳过，不影响其它有效节点", () => {
  const bad = "vmess://" + Buffer.from(JSON.stringify({ add: "", port: 443 })).toString("base64");
  const good = "vless://id@1.2.3.4:443#ok";
  const nodes = linksToNodes([bad, good, "not-a-link"], "1.2.3.4");
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].proto, "vless");
  assert.equal(nodes[0].host, "1.2.3.4");
  assert.equal(nodes[0].port, 443);
  assert.equal(linksToNodes([bad], "1.2.3.4").length, 0);
});

test("fscarmen 只读取 Throne 订阅，避免混入 v2rayn 和配置文件", () => {
  assert.ok(LINKS_COMMANDS.fscarmen.includes("subscribe/throne"));
  assert.equal(LINKS_COMMANDS.fscarmen.includes("subscribe/v2rayn"), false);
  assert.equal(LINKS_COMMANDS.fscarmen.includes("subscribe/*"), false);
});

test("链接导出命令以 exit 0 结尾，grep 失败不会污染退出码", () => {
  assert.match(LINKS_COMMANDS.sbm, /exit 0$/);
  assert.match(LINKS_COMMANDS.fscarmen, /exit 0$/);
});

test("端口按协议类型分组：UDP 端口不会再被算进 TCP", () => {
  const assigned = { "vless-xhttp-reality": 19877, anytls: 19878, hy2: 19879, tuic: 19880 };
  const split = splitAssignedPorts(["vless-xhttp-reality", "anytls", "hy2", "tuic"], assigned);
  assert.deepEqual(split.tcp, [19877, 19878]);
  assert.deepEqual(split.udp, [19879, 19880]);
  for (const item of PROTOCOLS) assert.ok(item.kind === "tcp" || item.kind === "udp", item.id);
});

test("端口按协议顺序分到 TCP / UDP 两栏，同号可跨栏复用", () => {
  const assigned = assignPorts(["vless-xhttp-reality", "vless-reality", "anytls", "hy2", "tuic"], { tcp: [443, 8443, 2053], udp: [8443, 1001] });
  assert.equal(assigned["vless-xhttp-reality"], 443);
  assert.equal(assigned["vless-reality"], 8443);
  assert.equal(assigned["anytls"], 2053);
  assert.equal(assigned["hy2"], 8443);
  assert.equal(assigned["tuic"], 1001);
  const same = assignPorts(["vless-xhttp-reality", "hy2"], { tcp: [443], udp: [443] });
  assert.equal(same["vless-xhttp-reality"], 443);
  assert.equal(same["hy2"], 443);
});

test("TCP / UDP 端口不混用：只会分给各自协议，缺的随机补", () => {
  const assigned = assignPorts(["vless-xhttp-reality", "hy2"], { tcp: [443, 8443], udp: [] });
  assert.equal(assigned["vless-xhttp-reality"], 443);
  assert.ok(assigned["hy2"] !== 443 && assigned["hy2"] !== 8443, "UDP 协议不应拿到 TCP 端口");
});

test("Snell 是 TCP 协议端口", () => {
  const snell = PROTOCOLS.find((item) => item.id === "snell");
  assert.equal(snell.kind, "tcp");
});

test("端口范围写法：10000-10010 会展开为连续端口并按协议顺序分配", () => {
  assert.deepEqual(normalizePortList("10000-10002, 20000"), [10000, 10001, 10002, 20000]);
  const assigned = assignPorts(["vless-xhttp-reality", "anytls"], { tcp: "10000-10010", udp: [] });
  assert.equal(assigned["vless-xhttp-reality"], 10000);
  assert.equal(assigned.anytls, 10001);
  const options = normalizeOptions({ script: "sbm", protocols: ["hy2", "tuic"], ports: { udp: "20000-20005" } });
  assert.deepEqual(options.ports.udp, [20000, 20001, 20002, 20003, 20004, 20005]);
  assert.deepEqual(normalizePortList("10005-10000"), []);
  assert.deepEqual(normalizePortList("1-5000"), []);
});

test("sbm 默认安装源为 GitHub，dl 为回退；非 https 拒绝", () => {
  const plan = buildDeployPlan({ name: "x", host: "203.0.113.1" }, { script: "sbm", protocols: ["hy2"] }, {});
  assert.equal(plan.installUrl, "https://raw.githubusercontent.com/uizzoo/singbox-manager/main/install.sh");
  assert.equal(plan.fallbackUrl, "https://dl.hand.cc.cd/install.sh");
  assert.throws(() => buildDeployPlan({ host: "h" }, { script: "sbm" }, { sbmBase: "http://evil.test" }), /https/);
  assert.throws(() => buildDeployPlan({ host: "h" }, { script: "sbm" }, { sbmBase: "https://x.test/$(id)" }), /非法|https/);
});
