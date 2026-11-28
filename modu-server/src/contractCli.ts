/**
 * `modu contract [--json]`：契约版本握手（Pro 用它判断是否兼容）。
 */
import { CONTRACTS_SUBPATHS, CONTRACTS_VERSION } from "@modu/core/contract/version.ts";

export async function runContract(argv: string[]): Promise<number> {
  const info = {
    ok: true,
    package: "@modu/contracts",
    version: CONTRACTS_VERSION,
    subpaths: [...CONTRACTS_SUBPATHS],
    schema: { pageSpec: 2 },
  };
  if (argv.includes("--json")) {
    console.log(JSON.stringify(info, null, 2));
  } else {
    console.log(`@modu/contracts ${CONTRACTS_VERSION}`);
    console.log(`subpaths: ${CONTRACTS_SUBPATHS.join(", ")}`);
  }
  return 0;
}
