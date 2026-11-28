/**
 * spec 应用门禁（studio-scope.md §8.2：studio 与 MCP 共用的同一套不变量）。
 *
 * 「校验 → diff → 应用」（铁律 4）的**应用**一步在这里收敛：
 *  - 校验：isPageSpecV2 + validateSpec（与编辑器 / `modu check` 同一函数）；
 *  - 测试工件闸门：specs 与 tests 同命运——任一校验不过，整个提案拒绝（断言 13）。
 *    完整性校验的实现因宿主而异（studio 从 live store 组 bundle；MCP 从项目文件组），
 *    由调用方经 `validateTests` 注入；
 *  - 落盘布局：`.modu/specs/<id>.json` + `.modu/tests/external/<specId>/…`，
 *    与 studio 的 ConfigSource 写路径、CLI `modu test` 读路径完全一致。
 *
 * 写入通道有意不同：studio 走 specStore → ConfigSource（内存同步读 + 异步落盘），
 * 无头（MCP）走注入的 io（Node fs port）。门禁与布局必须是同一份，形状不许分叉。
 */
import { validateSpec } from "./catalog.ts";
import { isPageSpecV2, type PageSpecV2 } from "./types.ts";

/** 页面 spec 在项目里的目录（与 config/workspaceSource.ts 的 SPECS_DIR 一致） */
export const SPECS_SUBDIR = ".modu/specs";

/** 测试工件目录（与 applyWithTests / dsl-test 约定一致） */
export function externalTestDir(specId: string): string {
  return `.modu/tests/external/${specId}`;
}

/** 一份 spec 的项目文件路径 */
export function specFilePath(specId: string): string {
  return `${SPECS_SUBDIR}/${specId}.json`;
}

/**
 * 测试工件的目标文件名（与 studio `persistProposalTests` 同一布局，防两处漂移）。
 * 形如 `.modu/tests/external/<specId>.<kind>.<targetId>.<index>.test.json`。
 */
export function externalTestFiles(
  specId: string,
  tests: unknown[],
): Array<{ file: string; raw: unknown }> {
  return tests.map((raw, index) => {
    const target = (raw as { target?: { kind?: unknown; id?: unknown } })?.target;
    const kind = typeof target?.kind === "string" ? target.kind : "unknown";
    const targetId =
      typeof target?.id === "string" ? target.id.replace(/[^\w.-]/g, "_") : "unknown";
    return {
      file: `${externalTestDir(specId)}.${kind}.${targetId}.${index}.test.json`,
      raw,
    };
  });
}

/** 落盘通道：只需写文件（相对项目根），目录由实现方负责创建 */
export interface SpecApplyIo {
  writeFile(path: string, content: string): Promise<void>;
}

export interface ApplySpecInput {
  /** 待应用的 PageSpec v2（未定型前传 unknown，由门禁判形） */
  spec: unknown;
  /** 配套 DSL 测试工件（可选） */
  tests?: unknown[];
  /**
   * 测试完整性闸门（可选；提供了 tests 且提供本函数才会跑）。
   * 返回错误列表，空数组 = 通过。
   */
  validateTests?: (spec: PageSpecV2, tests: unknown[]) => string[];
}

export interface ApplySpecResult {
  ok: boolean;
  errors: string[];
  /** 成功时实际写入的文件（相对项目根） */
  written: string[];
}

/**
 * 应用一份 spec（含配套测试工件）到项目文件。
 *
 * 注意顺序：**先全部校验，后写入**——校验失败时不产生任何文件（铁律 4 的「应用」不可半途）。
 */
export async function applySpecFiles(io: SpecApplyIo, input: ApplySpecInput): Promise<ApplySpecResult> {
  const errors: string[] = [];
  if (!isPageSpecV2(input.spec)) {
    errors.push("不是 PageSpec v2 结构（需要 version:2 / id / root / elements）");
  } else {
    const spec = input.spec as PageSpecV2;
    errors.push(...validateSpec(spec).errors);
    if (input.tests?.length && input.validateTests) {
      errors.push(...input.validateTests(spec, input.tests));
    }
  }
  if (errors.length > 0) return { ok: false, errors, written: [] };

  const spec = input.spec as PageSpecV2;
  const written: string[] = [];
  const specPath = specFilePath(spec.id);
  await io.writeFile(specPath, `${JSON.stringify(spec, null, 2)}\n`);
  written.push(specPath);
  if (input.tests?.length) {
    for (const entry of externalTestFiles(spec.id, input.tests)) {
      await io.writeFile(entry.file, `${JSON.stringify(entry.raw, null, 2)}\n`);
      written.push(entry.file);
    }
  }
  return { ok: true, errors: [], written };
}
