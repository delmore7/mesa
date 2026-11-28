/**
 * jsondir kind 的 ProviderFactory（铁律 9：新 kind = 三能力 + factories 注册一行，内核零改动）。
 *
 *  - buildProvider：内存过滤分页的只读 DataProvider（jsondir/adapter.ts）
 *  - introspect：文件首行采样推断 SchemaMeta（资源进 catalog → 结构树/AI catalog/页面生成全链路可用）
 *  - test：清单内每个文件都要存在且可解析（坏文件报出来，不静默）
 */
import type { ProviderFactory } from "../datasources/registry.ts";
import type { DataSourceDescriptor } from "../datasources/types.ts";
import { createJsondirDataProvider, jsondirSchemas, jsondirFiles, loadJsondirDatasets } from "./adapter.ts";

export const jsondirFactory: ProviderFactory = {
  buildProvider: (descriptor: DataSourceDescriptor) => createJsondirDataProvider(descriptor),

  introspect: async (descriptor: DataSourceDescriptor) => jsondirSchemas(descriptor),

  test: async (descriptor: DataSourceDescriptor) => {
    const files = jsondirFiles(descriptor);
    if (files.length === 0) {
      throw new Error("描述符没有声明 files（JSON 文件清单）；jsondir 只读清单内文件");
    }
    const datasets = await loadJsondirDatasets(descriptor);
    const missing = files.length - datasets.length;
    const detail =
      missing === 0
        ? `${files.length} 个 JSON 文件全部可读（${datasets.reduce((sum, item) => sum + item.rows.length, 0)} 行）`
        : `${datasets.length}/${files.length} 个文件可读${missing > 0 ? `，${missing} 个缺失或不是对象数组` : ""}`;
    return { count: datasets.length, detail };
  },
};
