/**
 * 基础版 0.8.0 起的对外环境变量口径是 `MESA_*`；内部历史代码仍直接读 `MODU_*`。
 *
 * 这里在进程入口做一次单向桥接：`MESA_X` → `MODU_X`（MESA 优先，覆盖同名旧值）。
 * 这样部署文档只需要写 `MESA_PROJECT_DIR` / `MESA_JWT_SECRET` 等新名，旧 `MODU_*`
 * 继续被历史代码和既有脚本读取，不需要在 265 个文件里逐处替换。
 * 未设置 MESA_* 时完全不改环境；所有键（不只已知列表）都按同一规则映射。
 *
 * 为什么放进程入口而不是各读取点：环境变量必须在模块加载期（MODU_FEATURES / MODU_EDITION
 * 等 feature 判定）就绪，模块内部再补已经太晚。入口：cli.ts / run.ts / main.ts。
 */
export const MESA_ENV_PREFIX = "MESA_";
export const LEGACY_ENV_PREFIX = "MODU_";

export function bridgeMesaEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const mapped: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(MESA_ENV_PREFIX) || value === undefined) continue;
    const legacy = `${LEGACY_ENV_PREFIX}${key.slice(MESA_ENV_PREFIX.length)}`;
    if (env[legacy] !== value) mapped.push(key);
    env[legacy] = value;
  }
  return mapped;
}

bridgeMesaEnv();
