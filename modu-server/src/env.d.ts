/**
 * server 侧的环境声明。
 *
 *  - `*?url`：core 的 mbel/kernel.ts 经 Vite `?url` 显式资产导入 wasm（§12.2）。
 *    浏览器侧由 vite/client 提供；server 的 tsconfig 无 DOM lib，这里补同形声明
 *    （server 不走该分支——Node 宿主经 setWasmBytesLoader 注入 fs 读取）。
 *  - `WebAssembly`：lib: ["ES2023"] 不含 wasm 命名空间（那是 DOM lib 的），Node 运行时支持它。
 */
declare module "*?url" {
  const src: string;
  export default src;
}

declare namespace WebAssembly {
  interface Module {}
  interface Instance<T extends Record<string, unknown> = Record<string, unknown>> {
    exports: T;
  }
  type ImportValue = unknown;
  type Exports = Record<string, unknown>;
  type ModuleImports = Record<string, ImportValue>;
  const compile: {
    (bytes: BufferSource, options?: { builtins?: string[]; importedStringConstants?: string }): Promise<Module>;
  };
  function instantiate(module: Module, imports?: Record<string, ModuleImports>): Promise<Instance<Exports>>;
}

declare type BufferSource = ArrayBufferView | ArrayBuffer;
