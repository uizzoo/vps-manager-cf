// SSH 执行层：ssh2 在 Workers 里只能走纯 JS 实现，加密算法必须限定为 AES-CTR。
// 依据：workerd 里默认算法会失败（GCM 无 auth tag、chacha20 无实现），AES-CTR 可完整握手 + 认证 + 执行命令。
import ssh2 from "ssh2";

const CIPHERS = ["aes128-ctr", "aes256-ctr"];
const DEFAULT_TIMEOUT = 60000;
const CONNECT_TIMEOUT = 25000;

// 主机指纹归一化：ssh2 的 hostHash=sha256 回调给的是 hex，而 OpenSSH 显示的是
// SHA256:<base64>，用户两种都可能填。统一转成小写 hex 再比；无法识别的格式返回 ""（校验时一律拒绝）。
export function normalizeFingerprint(value) {
  let text = String(value == null ? "" : value).trim().replace(/^SHA256:/i, "").trim();
  if (!text) return "";
  const hex = text.replace(/[:\s]/g, "");
  if (/^[0-9a-fA-F]{64}$/.test(hex)) return hex.toLowerCase();
  // OpenSSH base64：32 字节 => 43 字符 + 可选 "=" 填充，也容忍 base64url。
  text = text.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (!/^[A-Za-z0-9+/]{43}$/.test(text)) return "";
  try {
    const binary = atob(text + "=");
    if (binary.length !== 32) return "";
    return Array.from(binary, (ch) => ch.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  } catch {
    return "";
  }
}

export function fingerprintMatches(expected, actual) {
  const want = normalizeFingerprint(expected);
  const got = normalizeFingerprint(actual);
  if (!want || !got || want.length !== got.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i += 1) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

export function connectionOptions(vps, options = {}) {
  const config = {
    host: String(vps.host || ""),
    port: Number(vps.ssh_port != null ? vps.ssh_port : vps.sshPort) || 22,
    username: String(vps.ssh_user || vps.sshUser || "root"),
    readyTimeout: options.connectTimeoutMs || CONNECT_TIMEOUT,
    keepaliveInterval: 10000,
    algorithms: { cipher: CIPHERS }
  };
  const authKind = String(vps.auth_kind || vps.authKind || "password");
  if (authKind === "key" && (vps.private_key || vps.privateKey)) {
    config.privateKey = String(vps.private_key || vps.privateKey);
  } else {
    config.password = String(vps.password || "");
  }
  const expectedFp = String(vps.host_fingerprint || vps.hostFingerprint || "").trim();
  if (expectedFp) {
    config.hostHash = "sha256";
    // 填了指纹就必须校验：格式无法识别时 fingerprintMatches 恒为 false（fail-closed），不会静默放行。
    config.hostVerifier = (fp) => fingerprintMatches(expectedFp, fp);
  }
  if (options.hostHash) config.hostHash = options.hostHash;
  if (typeof options.hostVerifier === "function") config.hostVerifier = options.hostVerifier;
  return config;
}

export function openClient(vps, options = {}) {
  const config = connectionOptions(vps, options);
  const client = new ssh2.Client();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { client.end(); } catch {}
      reject(new Error("SSH 连接超时：" + config.host + ":" + config.port));
    }, (options.connectTimeoutMs || CONNECT_TIMEOUT) + 5000);
    client.once("ready", () => { clearTimeout(timer); resolve(client); });
    client.once("error", (error) => { clearTimeout(timer); reject(error); });
    try {
      client.connect(config);
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
}

export async function exec(vps, command, options = {}) {
  const client = await openClient(vps, options);
  return await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.end(); } catch {}
      resolve(value);
    };
    const timer = setTimeout(() => {
      finish({ code: 124, stdout, stderr: stderr + "\n[命令执行超时]" });
    }, options.timeoutMs || DEFAULT_TIMEOUT);
    client.exec(command, (error, stream) => {
      if (error) {
        clearTimeout(timer);
        try { client.end(); } catch {}
        if (settled) return;
        settled = true;
        reject(error);
        return;
      }
      // stdout/stderr 各用一个流式解码器：共用会把两路的半截多字节字符拼坏，
      // 逐 chunk toString 也会在分片边界产生乱码。close 时 flush 尾巴。
      const stdoutDecoder = new TextDecoder();
      const stderrDecoder = new TextDecoder();
      stream.on("data", (chunk) => {
        const text = stdoutDecoder.decode(chunk, { stream: true });
        stdout += text;
        if (text && options.onStdout) options.onStdout(text);
      });
      stream.stderr.on("data", (chunk) => {
        const text = stderrDecoder.decode(chunk, { stream: true });
        stderr += text;
        if (text && options.onStderr) options.onStderr(text);
      });
      stream.on("close", (code) => {
        const tailOut = stdoutDecoder.decode();
        const tailErr = stderrDecoder.decode();
        if (tailOut) { stdout += tailOut; if (options.onStdout) options.onStdout(tailOut); }
        if (tailErr) { stderr += tailErr; if (options.onStderr) options.onStderr(tailErr); }
        finish({ code: typeof code === "number" ? code : (stream.exitCode || 255), stdout, stderr });
      });
    });
  });
}

function b64encode(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function b64decode(text) {
  const binary = atob(String(text || "").replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function shellQuote(value) {
  return "'" + String(value == null ? "" : value).replace(/'/g, "'\\''") + "'";
}

export async function writeRemoteFile(vps, path, content) {
  const payload = b64encode(String(content == null ? "" : content));
  const tmp = path + ".vpsm-b64";
  const result = await exec(vps, "printf %s " + shellQuote(payload) + " > " + shellQuote(tmp) + " && base64 -d " + shellQuote(tmp) + " > " + shellQuote(path) + " && rm -f " + shellQuote(tmp) + " && chmod 600 " + shellQuote(path), { timeoutMs: 60000 });
  if (result.code !== 0) throw new Error("写入远端文件失败：" + (result.stderr || result.stdout || ("退出码 " + result.code)));
  return true;
}

export async function readRemoteFile(vps, path) {
  const result = await exec(vps, "base64 -w0 " + shellQuote(path) + " 2>/dev/null || base64 " + shellQuote(path), { timeoutMs: 60000 });
  if (result.code !== 0) throw new Error("读取远端文件失败：" + (result.stderr || ("退出码 " + result.code)));
  return b64decode(result.stdout.trim());
}

export async function listDir(vps, path) {
  const command = "cd " + shellQuote(path) + " 2>/dev/null && ls -la --time-style=+%Y-%m-%dT%H:%M:%SZ 2>/dev/null || ls -la";
  const result = await exec(vps, command, { timeoutMs: 30000 });
  if (result.code !== 0) throw new Error("列目录失败：" + (result.stderr || ("退出码 " + result.code)));
  const entries = [];
  for (const line of result.stdout.split("\n")) {
    if (!line || line.startsWith("total ")) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 8) continue;
    const mode = parts[0];
    const size = Number(parts[4]) || 0;
    const stamp = parts[5] || "";
    let name = parts.slice(7).join(" ");
    const arrow = name.indexOf(" -> ");
    if (arrow >= 0) name = name.slice(0, arrow);
    if (name === "." || name === "..") continue;
    const isDir = mode.startsWith("d");
    const isLink = mode.startsWith("l");
    entries.push({
      name,
      path: (path.replace(/\/+$/, "") || "") + "/" + name,
      type: isDir ? "dir" : (isLink ? "link" : "file"),
      // 前端历史协议使用布尔字段；同时保留 type 供新客户端使用。
      dir: isDir,
      link: isLink,
      size,
      mode,
      mtime: stamp
    });
  }
  return entries;
}

// 远端路径归一化（纯词法，不碰远端文件系统）：折叠 //、. 与 ..，.. 不能越过根。
// 否则 /etc/.、//etc、/tmp/../etc 这类写法能绕过下面的系统路径黑名单。
export function normalizeRemotePath(path) {
  const target = String(path == null ? "" : path).trim();
  if (!target.startsWith("/") || /[\0-\x1f\x7f]/.test(target)) return "";
  const parts = [];
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { parts.pop(); continue; }
    parts.push(part);
  }
  return "/" + parts.join("/");
}

const PROTECTED_REMOVE_ROOTS = ["/", "/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib64", "/proc", "/root", "/run", "/sbin", "/sys", "/usr", "/var"];
// 这些系统子树整体拒绝（含子路径）；/root、/home、/var、/usr/local、/opt 等用户数据区只护根目录本身，子路径可删。
const PROTECTED_REMOVE_SUBTREES = ["/bin", "/boot", "/dev", "/etc", "/lib", "/lib64", "/proc", "/sbin", "/sys", "/usr/bin", "/usr/include", "/usr/lib", "/usr/lib64", "/usr/sbin", "/var/lib"];

export function isProtectedRemovePath(path) {
  const normalized = normalizeRemotePath(path);
  if (!normalized) return true;
  if (PROTECTED_REMOVE_ROOTS.includes(normalized)) return true;
  return PROTECTED_REMOVE_SUBTREES.some((root) => normalized === root || normalized.startsWith(root + "/"));
}

export async function removeRemote(vps, path) {
  const target = normalizeRemotePath(path);
  if (!target || isProtectedRemovePath(target)) throw new Error("拒绝删除系统路径：" + String(path || ""));
  // 用归一化后的路径执行：不带尾斜杠时 rm -rf 对符号链接只删链接本身，不跟随到目标。
  const result = await exec(vps, "rm -rf -- " + shellQuote(target), { timeoutMs: 30000 });
  if (result.code !== 0) throw new Error("删除远端路径失败：" + (result.stderr || ("退出码 " + result.code)));
  return true;
}

// 远端「后台执行 + 落日志」：Worker 只负责点火，之后用短连接 tail 日志。
// 远端可能是只有 busybox 的 Alpine：启动器一律用 sh，并且把「脚本真的跑起来了没有」写进 exit 文件。
// 旧版用 setsid bash -c，机器上没 bash 时整条命令静默失败（日志 0 字节、退出码文件不生成）。
export async function startDetached(vps, paths, script) {
  await writeRemoteFile(vps, paths.script, script);
  const runner = "sh " + shellQuote(paths.script) + " > " + shellQuote(paths.log) + " 2>&1; echo $? > " + shellQuote(paths.exit);
  const command = [
    "chmod 700 " + shellQuote(paths.script),
    "rm -f " + shellQuote(paths.exit),
    ": > " + shellQuote(paths.log),
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH",
    "if command -v setsid >/dev/null 2>&1; then ( setsid sh -c " + shellQuote(runner) + " >/dev/null 2>&1 < /dev/null & ); " +
      "else ( nohup sh -c " + shellQuote(runner) + " >/dev/null 2>&1 < /dev/null & ); fi",
    "sleep 1",
    "echo started"
  ].join("; ");
  const result = await exec(vps, command, { timeoutMs: 30000 });
  if (result.code !== 0) {
    throw new Error("启动部署失败（退出码 " + result.code + "）：" + (result.stderr || result.stdout || "").trim().slice(0, 300));
  }
  return true;
}

export async function pollLog(vps, paths, after, timeoutMs) {
  const offset = Math.max(0, Number(after) || 0);
  const marker = String(paths.script || "").split("/").pop();
  const command = [
    "S=0; if [ -f " + shellQuote(paths.log) + " ]; then S=$(wc -c < " + shellQuote(paths.log) + " | tr -d ' '); fi",
    "tail -c +" + (offset + 1) + " " + shellQuote(paths.log) + " 2>/dev/null",
    "printf '\\n__VPSM_META__\\n'",
    "printf '%s\\n' \"$S\"",
    "if [ -f " + shellQuote(paths.exit) + " ]; then printf 'state=done\\n'; printf 'exit=%s\\n' \"$(cat " + shellQuote(paths.exit) + " 2>/dev/null)\"",
    "else if ps 2>/dev/null | grep -F " + shellQuote(marker) + " | grep -v grep >/dev/null 2>&1; then printf 'state=running\\n'; else printf 'state=gone\\n'; fi; fi"
  ].join("; ");
  const result = await exec(vps, command, { timeoutMs: Math.min(30000, Math.max(2000, Number(timeoutMs) || 30000)) });
  const raw = result.stdout || "";
  const index = raw.indexOf("__VPSM_META__");
  const body = index >= 0 ? raw.slice(0, index) : raw;
  const metaText = index >= 0 ? raw.slice(index + 13) : "";
  const metaLines = metaText.split("\n").map((line) => line.trim()).filter(Boolean);
  const size = Number(metaLines[0]) || 0;
  const stateLine = metaLines.find((line) => line.startsWith("state=")) || "state=gone";
  const exitLine = metaLines.find((line) => line.startsWith("exit="));
  const state = stateLine.slice(6);
  const exitCode = exitLine ? Number(exitLine.slice(5)) : null;
  return {
    text: body.replace(/\n$/, ""),
    offset: size,
    state,
    running: state === "running",
    alive: state !== "gone",
    exitCode: state === "done" && Number.isFinite(exitCode) ? exitCode : null,
    stderr: result.stderr || "",
    code: result.code
  };
}
export default { connectionOptions, openClient, exec, readRemoteFile, writeRemoteFile, listDir, removeRemote, startDetached, pollLog, shellQuote, normalizeFingerprint, fingerprintMatches, normalizeRemotePath, isProtectedRemovePath };
