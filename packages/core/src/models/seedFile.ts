/**
 * 种子文件形态与「可刷新」判定（`.modu/seeds/<table>.json`）。
 *
 * 两种形态（project-model-and-programmability.md §2.5）：
 *   - 对象数组（默认）：**只首次铺底**，表非空就整表跳过，种子改了也不覆盖已有行；
 *   - `{ "refresh": true, "rows": [ ... ] }`：参考表**显式声明**，表非空且内容指纹
 *     变化时才整表重灌（数据只来自种子、运行时从不写的表才允许这样声明）。
 *
 * 为什么从「按表名硬编码名单」改成显式声明：表名不是所有权。旧实现里任何客户项目
 * 只要有一张叫 `snapshot` / `verdict` / `candidate` 的业务表，种子文件命中同名就会在
 * 启动期被 `delete` 后重灌——这是模型迁移链路里唯一会删业务数据的地方。现在只有
 * 项目自己在种子文件里写了 `refresh: true`，才允许重灌。
 *
 * 纯函数、零依赖：core 与 server 共用同一份解析，不再各维护一份名单。
 */

export interface SeedFileShape {
  /** 原始行数据（校验交给 validateSeed：必须是对象数组） */
  rows: unknown;
  /** 是否允许「变则整表重灌」（只对显式声明的参考表为 true） */
  refresh: boolean;
}

/** 解析种子文件：数组 = 默认；对象 = `{ refresh?: boolean, rows: [] }` */
export function parseSeedFile(raw: unknown): SeedFileShape {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    if (!("rows" in record)) {
      throw new Error('种子文件对象形态必须写成 { "refresh": true|false, "rows": [ ... ] }');
    }
    if (record.refresh !== undefined && typeof record.refresh !== "boolean") {
      throw new Error('种子文件的 "refresh" 必须是布尔值 true / false');
    }
    return { rows: record.rows, refresh: record.refresh === true };
  }
  return { rows: raw, refresh: false };
}

/**
 * 旧版按表名自动重灌的名单。
 *
 * **只用于升级提示，不参与任何写决策**：这些表名如果仍以数组形态出现（没有显式
 * `refresh: true`），启动时会提示「升级后默认不再重灌，要恢复请改成对象形态」，
 * 避免参考表静默停在旧数据上（旧版的真实故障：各浏览器看到不同数据日）。
 */
export const LEGACY_AUTO_REFRESH_TABLES: ReadonlySet<string> = new Set([
  "snapshot",
  "verdict",
  "macro_day",
  "calc_log",
  "data_stage",
  "macro_transmission",
  "entry_stat",
  "clause_stat",
  "holding_detail",
  "candidate",
]);

/** 旧名单表名以数组形态出现时的升级提示（不删除任何数据） */
export function legacyRefreshHint(table: string): string | undefined {
  if (!LEGACY_AUTO_REFRESH_TABLES.has(table)) return undefined;
  return (
    `种子 ${table}：旧版本按表名自动重灌，现在改为显式声明，默认只首次铺底（已有数据不会被覆盖）。` +
    `若这张表的数据确实只来自种子，把 .modu/seeds/${table}.json 改成 ` +
    `{ "refresh": true, "rows": [ ... ] } 即可恢复「变则重灌」。`
  );
}
