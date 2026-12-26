// Durable Object 入口：类名用 V2 是因为线上 vps-manager 的 SshSession 命名空间
// 在旧版普通 class 下创建后整个 Worker 启动即 1101（同代码换新脚本正常），
// 换新类名+新迁移绕开坏掉的命名空间，旧类由 deleted_classes 清理（会话无持久数据）。
// SQLite 版 DO（new_sqlite_classes 迁移）要求类继承
// cloudflare:workers 的 DurableObject 基类，普通 class 在线上会让整个
// Worker 启动失败（所有路由 1101 且无调用日志）。逻辑本体在 webssh.js，
// 这里只做基类适配，方便 Node 单测直接测逻辑本体。
import { DurableObject } from "cloudflare:workers";
import { SshSession as SshSessionImpl } from "./webssh.js";

export class SshSessionV2 extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.impl = new SshSessionImpl(ctx, env);
  }

  fetch(request) {
    return this.impl.fetch(request);
  }

  alarm() {
    return this.impl.alarm();
  }
}
