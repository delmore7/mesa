/**
 * 驱动层类型口径：`date` 列一律按**日历日字符串**进出，不经过 JS `Date`。
 *
 * 为什么必须钉在驱动边界：两个驱动对 DATE（OID 1082）的默认解码不同——
 *  - `pg`（DSN 模式）返回**本地零点**的 Date：Asia/Shanghai 下 `2026-12-03` 变成
 *    `2026-12-02T16:00:00.000Z`（JSON / toISOString / MBEL env 全都看到 12-02）；
 *  - PGlite 返回 **UTC 零点**的 Date。
 * 于是同一条业务日在两种部署里能差一天，而「读订单 sample_date 判超期 / 发 YC 号 /
 * 写台账」都是先读后算——错日、错号、假超期从此路径复发，纠数据也治不好（每次读又错）。
 *
 * 修法不是在各调用点做时区换算（那要区分驱动、时区正负，注定漏），而是让 DATE
 * 永远以 `YYYY-MM-DD` 字符串出现：日历日没有时刻，也就没有偏移可丢。
 *
 * 写侧同口径由 `businessTables.normalizeValues` 兜：命门值万一是 Date，按本地日历日
 * 落列，不交给 SQL 绑定层按 UTC 截断。
 */

import { TypeOverrides, types as pgTypes } from "pg";

/** PGlite `create(..., { parsers })` 用：DATE(1082) 原文返回（PG 输出本身就是 YYYY-MM-DD） */
export const pgliteDateParsers: Record<number, (value: string) => string> = {
  1082: (value) => value,
};

/**
 * pg.Pool 用的 `types`：只覆写 DATE，其余沿用 pg 默认解析。
 *
 * 每池一份（`new TypeOverrides` 自带独立 text/binary 覆盖表），不改 `pg.types` 全局——
 * 同进程里其它非 MESA 代码（或测试）不该被顺手改掉解析口径。
 */
export function pgDateStringTypes(): TypeOverrides {
  const overrides = new TypeOverrides(pgTypes);
  overrides.setTypeParser(1082, (value: string) => value);
  return overrides;
}
