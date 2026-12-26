// ssh2/lib/agent.js 在模块加载时读 __dirname 拼 pagent.exe 路径，Workers 里没有这个变量。
// 必须在任何 ssh2 import 之前执行，所以本文件要作为入口的第一个 import。
globalThis.__dirname = "/";
globalThis.__filename = "/worker.js";

export {};
