import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parentPort } from "node:worker_threads";

interface WasmExports {
  eval_expr(source: string, context: string, engine: string): string;
  eval_checked(source: string, context: string, engine: string): string;
  eval_with_functions(
    source: string,
    context: string,
    functions: string,
    mode: string,
    engine: string,
  ): string;
}

let wasm: WasmExports | null = null;

async function init(): Promise<void> {
  const bytes = readFileSync(join(__dirname, "../wasm/mbel.wasm"));
  const compile = WebAssembly.compile as unknown as (
    input: BufferSource,
    options: { builtins: string[]; importedStringConstants: string },
  ) => Promise<WebAssembly.Module>;
  const module = await compile(bytes, {
    builtins: ["js-string"],
    importedStringConstants: "_",
  });
  const instance = await WebAssembly.instantiate(module, {
    // v0.5.0：now 导入是 i64（必须 BigInt），值域 Unix 毫秒（wasm 内部 ×1e6 转纳秒）。
    // 传 Number 在调用 now() 时抛 "Cannot convert … to a BigInt"；
    // 传纳秒值则 now() Int64 溢出为负——两者都实测过。
    __moonbit_time_unstable: { now: () => BigInt(Date.now()) },
  });
  wasm = instance.exports as unknown as WasmExports;
  parentPort?.postMessage({ ready: true });
}

function run(
  kind: "validate" | "evaluate",
  source: string,
  context: string,
  functions: string | undefined,
): string {
  if (!wasm) throw new Error("evaluator is not ready");
  if (kind === "validate") {
    const wrapped = `type(${source})`;
    if (functions) {
      return wasm.eval_with_functions(wrapped, context, functions, "checked", "walk");
    }
    return wasm.eval_checked(wrapped, context, "walk");
  }
  if (functions) {
    return wasm.eval_with_functions(source, context, functions, "eval", "walk");
  }
  return wasm.eval_expr(source, context, "walk");
}

parentPort?.on("message", (message: {
  id: number;
  kind: "validate" | "evaluate";
  source: string;
  context: string;
  functions?: string;
}) => {
  try {
    const raw = run(message.kind, message.source, message.context, message.functions);
    parentPort?.postMessage({ id: message.id, raw });
  } catch (error) {
    parentPort?.postMessage({
      id: message.id,
      thrown: (error as Error).message,
    });
  }
});

void init().catch((error) => {
  parentPort?.postMessage({ fatal: (error as Error).message });
});
