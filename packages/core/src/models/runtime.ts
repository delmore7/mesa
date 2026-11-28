/**
 * 项目模型运行时：workbench 启动期的「自动迁移 + 种子铺底」（project-model doc §2.5）。
 *
 * 为什么需要：项目库的建表与铺底如果只靠人工在 studio 点「应用迁移」，workbench 用户
 * 打开时他的项目里可能还没有 modu_app 表，CRUD 会直接 `relation does not exist`。
 * systemStore 用「开库 → 迁移 → 播种」解决了同一问题，这里对业务模型做对称的事。
 *
 * N 卡 R2-A 起：**注入了 opener 的宿主**才在这里跑迁移（契约测试注入 PGlite memory://）；
 * 纯浏览器（hub / 发布模式）没有 opener，迁移与种子由服务端启动期完成，这里直接就绪（见 run()）。
 *
 * 纪律：
 *  - 只应用迁移引擎的 **safe 步骤**（create table / add column / add index / add enum value），
 *    drop/rename 永不自动执行（planMigrations 本来就只产出 safe 自动步骤）；
 *  - 种子只在表空时插入（幂等，见 models/seed.ts）；
 *  - 不 await 进首屏（与 systemStore.hydrate 同一先例）；状态经 modelsRuntimeStore 暴露；
 *  - pglite provider 在 CRUD 前等待 ready（ensureModelRuntime().ready），避免首请求撞上「表还没建」。
 *
 * 种子来源（hub / 发布模式）：HubConfig.seeds —— `{ "<table>": <对象数组> }`；
 * studio 项目模式不自动跑种子（铺底走模型页的「导入种子」按钮，人工确认）。
 */
import { getApp } from "../apps/store.ts";
import { getConfigSource } from "../config/configSource.ts";
import { hasProjectDatabaseOpener, migrateProjectModels } from "./db.ts";
import { modelStore } from "./store.ts";
import { applySeed } from "./seed.ts";

export interface ModelRuntimeState {
  status: "idle" | "migrating" | "ready" | "error";
  /** 自动迁移应用的 SQL 步数 */
  applied: number;
  /** 种子结果（表 → 插入行数或跳过原因） */
  seeds: Array<{ table: string; inserted?: number; skipped?: string }>;
  error?: string;
}

let state: ModelRuntimeState = { status: "idle", applied: 0, seeds: [] };
const listeners = new Set<() => void>();

function emit(patch: Partial<ModelRuntimeState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

/** 页面可订阅的运行时状态（迁移中/失败提示用；studio 不消费，workbench 预留展示） */
export const modelsRuntimeStore = {
  getSnapshot: (): ModelRuntimeState => state,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** 就绪门：provider 的 CRUD 在发 SQL 前等它（表结构未就绪时快速失败不如等 100ms） */
let readyPromise: Promise<void> | undefined;

/** 幂等入口：多次调用共享同一次迁移+种子（bootstrap 与 provider 竞争时只跑一遍） */
export function ensureModelRuntime(): Promise<void> {
  if (!readyPromise) readyPromise = run().catch(() => undefined); // 失败也被 provider 的状态暴露
  return readyPromise;
}

async function run(): Promise<void> {
  const models = modelStore.list();
  if (models.length === 0) {
    emit({ status: "ready" });
    return;
  }
  // N 卡 R2-A 之后浏览器不再持有项目库：没有注入 opener 的宿主（hub / 发布模式的纯浏览器）
  // 里，建表与铺底是**服务端启动期**的职责（serve 首开自动迁移 + 种子），这里直接就绪。
  // 不再发起一次注定失败的迁移——那只会往控制台刷「没有注入项目库 opener」并让
  // 「零控制台错误」类浏览器门禁（verify:datastat:browser B9）永远红。
  // 契约测试 / 服务端注入了 opener 的上下文照旧走真实迁移，迁移失败依然大声报错。
  if (!hasProjectDatabaseOpener()) {
    emit({ status: "ready", applied: 0, seeds: [] });
    return;
  }
  emit({ status: "migrating" });
  try {
    const { applied, db: projectDb } = await migrateProjectModels(models, { appId: getApp().id });
    // 种子：hub / 发布模式的快照（studio 项目模式走模型页手动导入，不在这里自动铺）
    const seedsRaw = getConfigSource().read<Record<string, unknown>>("seeds");
    const seedResults: ModelRuntimeState["seeds"] = [];
    if (seedsRaw && typeof seedsRaw === "object" && !Array.isArray(seedsRaw)) {
      // 复用迁移那条连接：同路径再开一个 PGlite 会在 IndexedDB 上互等锁
      for (const [table, rows] of Object.entries(seedsRaw)) {
        seedResults.push(await applySeed(projectDb, models, table, rows));
      }
    }
    emit({ status: "ready", applied, seeds: seedResults });
  } catch (error) {
    // 迁移/种子失败不阻塞页面，但必须留痕：否则「页面全空」会没有任何线索
    console.error("[modu] 项目模型迁移或种子失败：", error);
    emit({
      status: "error",
      error: error instanceof Error ? error.message : String(error),
    });
    throw error; // ensureModelRuntime 的 catch 兜住；状态里已留底
  }
}

/** 测试隔离用（verify:model 复位单例状态） */
export function resetModelRuntimeForTest(): void {
  readyPromise = undefined;
  state = { status: "idle", applied: 0, seeds: [] };
}
