/** 契约包版本（与 packages/contracts/package.json 的 version 同步；dist 门禁会核）。 */
export const CONTRACTS_VERSION = "0.7.0";

/** 对外承诺的契约子路径（Pro 只允许 import 这些）。 */
export const CONTRACTS_SUBPATHS = [
  "menu",
  "model",
  "spec",
  "mbel",
  "logic",
  "datasource",
  "license",
  "cockpit",
  "approvals",
] as const;
