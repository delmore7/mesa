/**
 * pglite kind 的 ProviderFactory（铁律 9：新 kind = 三能力 + factories 注册一行，内核零改动）。
 *
 *  - buildProvider：服务端模式下装配**代理 provider**（浏览器不再持有项目库——N 卡 R2-A
 *    删除 idb:// 通道，shop 案例 README 缺口 G10）；serve / Node 上下文仍直查（pglite/provider.ts）。
 *    serve 的数据代理对 pglite 描述符本就直查项目库（dataProxy.ts：`pglite` 或无 baseUrl 的
 *    `proxy` 同一通道），读侧 casbin + 数据范围、写侧写网关照常生效。
 *  - introspect：**从模型 spec 合成 SchemaMeta（零查询）**——数据源预览/SchemaGraph/AI catalog
 *    因此零改造即用项目模型；schema 名固定 modu_app
 *  - test：真开一次项目库数表（只读 information_schema；仅 serve / Node 上下文）
 */
import type { ProviderFactory } from "../datasources/registry.ts";
import { createProxyDataProvider } from "../datasources/proxyProvider.ts";
import { isServerMode } from "../server/config.ts";
import { modelStore } from "../models/store.ts";
import { modelSchemas, openProjectDatabase, readLiveSchema } from "../models/db.ts";
import { MODEL_APP_SCHEMA } from "../models/types.ts";
import { createPgliteDataProvider } from "./provider.ts";

export const pgliteFactory: ProviderFactory = {
  buildProvider: (descriptor) =>
    isServerMode() ? createProxyDataProvider(descriptor.id) : createPgliteDataProvider(),

  // 数据源 id 必须用**描述符自己的 id**：写死 "pglite" 时，任何别的 id
  // （例如本项目叫 "project"）都拿不到 catalog 元数据，表现为「表格里的
  // 日期列显示成 Date.toString、三态列显示成 true/false」——因为 DataTable
  // 按 resourceId 查不到表，只好退回纯字符串渲染。
  introspect: async (descriptor) => modelSchemas(modelStore.list(), descriptor.id),

  test: async () => {
    try {
      const db = await openProjectDatabase();
      const live = await readLiveSchema(db);
      return {
        count: live.tables.size,
        detail: live.schemaExists
          ? `${MODEL_APP_SCHEMA}:${live.tables.size} 张模型表`
          : `项目库已连接（${MODEL_APP_SCHEMA} schema 尚未创建，先在「项目模型」应用迁移）`,
      };
    } catch (error) {
      throw new Error(`项目库打不开：${error instanceof Error ? error.message : String(error)}`);
    }
  },
};
