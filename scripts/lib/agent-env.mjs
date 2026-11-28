/**
 * 剥掉「编辑器 / Agent 注入的文件系统 shim」。
 *
 * 为什么需要它：常驻服务必须能独立读写磁盘，不能依赖某个外部进程的连接。
 *
 * 事故记录（2026-11-12，两次）：
 *  1. hub 进程从 Agent 的 shell 里起来，`NODE_OPTIONS` 带着
 *     `--require .../node-language-shim.cjs`。这个 shim 把 `readFileSync` 转发给
 *     sandbox broker，而 broker 只活在某一次工具调用里 —— 调用一结束连接就断。
 *     于是 hub 每读一次静态文件都抛 `connect failed: Connection refused`。
 *  2. 先表现成「进程直接退出、浏览器 502」（handler 没有兜底），
 *     补了 try/catch 之后变成「每个请求 500、页面永远打不开」。
 *
 * 结论：进程生命周期长于 broker 时，必须把注入剥掉，让 node 用原生 fs。
 * 只剥注入，不碰用户自己的 NODE_OPTIONS —— 其它 flag（内存上限、实验特性）原样保留。
 */

/** 已知会接管 fs 的 shim 文件名 */
const FS_SHIM_PATTERN = /node-(?:language|brokered-fs)-shim\.cjs/;

/**
 * @param {Record<string, string | undefined>} env 一般是 `{ ...process.env }`
 * @returns {Record<string, string | undefined>} 同一个对象（原地修改后返回，便于链式使用）
 */
export function stripAgentFsInjection(env) {
  const raw = env.NODE_OPTIONS;
  if (typeof raw === "string" && raw.trim()) {
    // NODE_OPTIONS 是 shell 风格串：--require="/a/b.cjs" --max-old-space-size=2048
    const tokens = raw.match(/--[^\s=]+(?:=(?:"[^"]*"|'[^']*'|\S*))?|\S+/g) ?? [];
    const kept = tokens.filter((token) => !(token.startsWith("--require") && FS_SHIM_PATTERN.test(token)));
    if (kept.length > 0) env.NODE_OPTIONS = kept.join(" ");
    else delete env.NODE_OPTIONS;
  }
  delete env.CODEBUDDY_BROKERED_FS_HOOK_ENABLED;
  for (const key of Object.keys(env)) {
    if (key.startsWith("CODEBUDDY_SANDBOX_BROKER_")) delete env[key];
  }
  return env;
}
