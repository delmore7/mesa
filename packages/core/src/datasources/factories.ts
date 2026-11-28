/**
 * 工厂注册的**装配点**（shell 在启动时 import 一次）。
 *
 * 放在这里而不是 registry 里，是为了让方向保持正确：
 *   adapter（supabase / rest）→ core（registry 的 registerProviderFactory）
 * 内核不认识任何具体 adapter，只认识 ProviderFactory 这个接口。
 */
import { registerProviderFactory } from "./registry.ts";
import { postgrestFactory } from "../supabase/datasourceFactories.ts";
import { restFactory } from "../rest/datasourceFactory.ts";
import { createProxyDataProvider } from "./proxyProvider.ts";
import { pgliteFactory } from "../pglite/factory.ts";
import { modelStore } from "../models/store.ts";
import { modelSchemas } from "../models/db.ts";
import { jsondirFactory } from "../jsondir/factory.ts";

export function registerAllProviderFactories(): void {
  registerProviderFactory("postgrest", postgrestFactory);
  registerProviderFactory("rest", restFactory);
  /*
   * proxy：请求打到服务端 /api/data，但**表结构就是本项目的模型**（服务端项目库同 schema）。
   * 必须提供 introspect —— 否则 DataTable 拿不到列元数据，布尔列会退化成裸 true/false、
   * 日期列显示成 Date 字符串（AGENTS 验收里专门列的两条）。
   */
  registerProviderFactory("proxy", {
    buildProvider: (descriptor) => createProxyDataProvider(descriptor.id),
    introspect: async (descriptor) => modelSchemas(modelStore.list(), descriptor.id),
  });
  registerProviderFactory("pglite", pgliteFactory); // 项目自有库（铁律 2 v2.5）
  registerProviderFactory("jsondir", jsondirFactory); // 本地 JSON 文件只读直连（datasources.md §3.5）
  // mock 由内核直接实现（见 registry.buildProvider），不需要注册
}
