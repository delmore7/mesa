/**
 * `modu catalog [--json]`：物料契约目录（与浏览器/validate 同一份 catalog）。
 *
 * 原实现只在仓库态 dispatcher（scripts/modu.mjs）里；L53 的 validate 已把 catalog 带进
 * server 载体，这里把同一个 catalogSchema() 暴露成安装态可用命令。
 */
import { catalogSchema, listMaterials, materialsByCategory } from "@modu/core/spec/catalog.ts";
import "@modu/core/spec/contracts/index.ts";
import "@modu/core/pages/materials/refineContracts.ts";

export async function runCatalog(argv: string[]): Promise<number> {
  if (argv.includes("--json")) {
    console.log(JSON.stringify({ ok: true, catalog: catalogSchema() }, null, 2));
    return 0;
  }
  const materials = listMaterials();
  console.log(`modu catalog · ${materials.length} 个物料契约\n`);
  for (const [category, list] of materialsByCategory()) {
    console.log(`${category}（${list.length}）`);
    for (const material of list) {
      const shape = (material.props as { shape?: Record<string, unknown> } | undefined)?.shape;
      const props = shape ? Object.keys(shape).join(", ") : "（自由）";
      console.log(`  ${material.name.padEnd(14)} ${material.title}`);
      console.log(`      props: ${props}`);
      if (material.events?.length) console.log(`      events: ${material.events.map((event) => event.name).join(", ")}`);
      if (material.slots?.length) console.log(`      slots: ${material.slots.map((slot) => slot.name).join(", ")}`);
    }
    console.log("");
  }
  console.log("提示：feature 提供的物料（ResourceList 等）由浏览器侧注册，不在此列表内");
  return 0;
}
