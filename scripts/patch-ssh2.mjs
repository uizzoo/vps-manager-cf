// 让 ssh2 能在 Cloudflare Workers 里打包：去掉两个 .node 原生模块依赖。
// 幂等：重复执行为空操作。必须在 wrangler 打包前运行（npm run dev / deploy 已内置）。
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const files = {
  crypto: join(root, "node_modules/ssh2/lib/protocol/crypto.js"),
  constants: join(root, "node_modules/ssh2/lib/protocol/constants.js")
};

let changed = 0;

if (existsSync(files.crypto)) {
  const source = readFileSync(files.crypto, "utf8");
  const target = "binding = require('./crypto/build/Release/sshcrypto.node');";
  if (source.includes(target)) {
    writeFileSync(files.crypto, source.split(target).join("throw new Error('native sshcrypto disabled for workers'); //"));
    changed += 1;
  }
}

if (existsSync(files.constants)) {
  const source = readFileSync(files.constants, "utf8");
  const target = "require('cpu-features')";
  if (source.includes(target)) {
    writeFileSync(files.constants, source.split(target).join("(() => ({ cpuInfo: null, cpuInfoList: [] }))"));
    changed += 1;
  }
}

console.log(changed ? "ssh2 patched (" + changed + " file)" : "ssh2 already patched");
