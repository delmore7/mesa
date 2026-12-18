/**
 * 启动引导：初始化配置源 → 水合各 store → 再渲染 React。
 *
 * 顺序很重要：store 是模块级单例，构造发生在 import 期（此时本地数据库还没读出来），
 * 所以必须在这里显式水合，保证首屏渲染拿到的就是正确配置。
 */
import { catalogStore } from "../catalog/catalogStore.ts";
import { menuStore } from "../lowcode/menuStore.ts";
import { resourceStore } from "../lowcode/resourceStore.ts";
import { rbacStore } from "../permission/store.ts";
import { getApp } from "../apps/store.ts";
import { specStore } from "../spec/store.ts";
import { dataSourceStore } from "../datasources/store.ts";
import { modelStore } from "../models/store.ts";
import { ensureModelRuntime } from "../models/runtime.ts";
import { logicStore } from "../logic/store.ts";
import { builtinMockDescriptor } from "../datasources/registry.ts";
import { MOCK_DATA_SOURCE_ID } from "../datasources/mock/tables.ts";
import { iamStore } from "../iam/store.ts";
import { systemStore } from "../system/store.ts";
import { isSystemFeatureEnabled } from "../system/types.ts";
import { buildPermissionObjects } from "../iam/model.ts";
import { installPermissionRegistry } from "../iam/registry.ts";
import { BUILD_EDITION, BUILD_SURFACE } from "../surface/index.ts";
import { registerEditionFeatures } from "../features/ensureEditionFeatures.ts";
import { getWorkspacePort } from "../workspace/registry.ts";
import { workspaceStore } from "../workspace/store.ts";
import { setAppForProject } from "../apps/store.ts";
import type { AppManifest } from "../apps/types.ts";
import { parseManifest } from "../apps/manifestFile.ts";
import { themeStore } from "../theme/store.ts";
import { WorkspaceConfigSource, type WorkspaceLoadIssue } from "./workspaceSource.ts";
import { getConfigSource, initConfig, setConfigSource } from "./configSource.ts";
import { configEndpointForServer, fetchHubConfig, hubConfigFailure, hubEndpoint, HubConfigSource, releaseConfig } from "./hubSource.ts";
import { getServerBinding, initServerConnection, probeServerAuth } from "../server/config.ts";

export interface BootstrapResult {
  kind: string;
  appId: string;
  migrated: number;
  keys: number;
  /** 本次补入的内置页面 spec 数 */
  seededSpecs: number;
}

export async function bootstrapConfig(): Promise<BootstrapResult> {
  // ---- 版次 feature 声明（editions.md §3.1）----
  // 必须在一切 manifest 解析（parseManifest/validateManifest）与菜单装配之前：
  // builtin.ts 只注册 community 3 条，企业 11 条在这里经 BUILD_EDITION 守卫补注册——
  // community 构建该守卫折叠成死分支，builtin-enterprise 物理不在产物里。
  await registerEditionFeatures();

  // ---- server 绑定（server-runtime.md / req-20261101-distributed-app-binding）----
  // 必须在读配置前解析：?server= > __MODU_SERVER_URL__ > VITE_MODU_SERVER_URL > 未连接。
  // hub 注入的 __MODU_SERVER_URL__ 是相对路径 /__srv__（hub 反代 serve）——相对值经
  // 统一拼接逻辑产出同域请求，局域网/隧道/容器外的访问者零配置可用。
  const serverConnected = initServerConnection();
  const binding = getServerBinding();
  if (serverConnected) {
    // 探测认证档位：关闭认证的本地开发态不该被登录页挡住（登录门在 workbench routes 里）
    const authDisabled = await probeServerAuth();
    console.info(
      `[modu] server 绑定：${binding.url}（来源 ${binding.source}${binding.appId ? `，应用 ${binding.appId}` : ""}` +
        `${authDisabled ? "，认证已关闭（开发态）" : ""}）`,
    );
  }

  // ---- 项目模式（studio 专有）----
  // 顺序：先在本地库初始化（iam 口令/会话等本机态的兜底），再尝试恢复项目；若恢复成功，
  // 把配置源切到项目目录并重新水合 pages/menus/datasources/iam 等项目配置。
  // 注意：iam 的**授权数据**走项目文件（.modu/iam.json，无凭据），口令摘要与会话走本地键
  // （studio-scope.md §1b 凭据模型）——所以本地源必须注入作为 fallback。
  const local = await initConfig();
  let projectMode: { appId: string; specs: number; loaded: string[]; issues: WorkspaceLoadIssue[] } | undefined;

  if (BUILD_SURFACE === "studio") {
    await workspaceStore.restore();
    const project = workspaceStore.getSnapshot().project;
    const port = getWorkspacePort();
    if (project && port) {
      try {
        // AppManifest 文件化：project.json 就是 manifest（含壳版本 pin）
        const raw = await port.readFile(project, ".modu/project.json");
        const manifest = raw ? parseManifest(raw, project.id) : undefined;
        if (manifest) setAppForProject(manifest);
        const source = new WorkspaceConfigSource(project, port, project.id, getConfigSource());
        const loaded = await source.loadFromProject();
        const loadResult = { issues: source.loadIssues() };
        setConfigSource(source);
        projectMode = { appId: project.id, specs: loaded.specs, loaded: loaded.loaded, issues: loadResult.issues };
      } catch (error) {
        console.warn("[modu] 项目配置加载失败，回退本地库：", error);
      }
    }
  }

  // ---- 项目模式（hub / serve 侧，窄例外 4）----
  // 由 hub serve 时 URL 带 ?project=（或 ?server=）；一次性只读拉取配置（含 iam 授权数据，无凭据），
  // 口令摘要/会话等本机态走本地键（§1b 凭据模型）。
  // 2026-11-01：studio 也走这条——工作区页删除后，配置台用 `?project=<id>&hub=<hub 地址>` 挂到运行中的 hub，
  // 不再依赖浏览器 FSA 选目录（headless-studio.md 第二刀）。
  let hubMode: { appId: string; specs: number } | undefined;
  if (projectMode === undefined) {
    // 发布模式优先：配置已内联，不依赖任何服务
    const released = releaseConfig();
    if (released) {
      const appId = typeof released.project?.id === "string" ? released.project.id : "release";
      if (released.project) setAppForProject({ ...released.project, id: appId } as AppManifest);
      setConfigSource(new HubConfigSource(appId, released, getConfigSource()));
      hubMode = { appId, specs: released.pages.length };
    }
    /*
     * serve --dist 形态（桌面版）：HTML 注入 __MODU_SERVER_URL__=/__srv__ 与 __MODU_APP_ID__，
     * URL 上没有任何 ?project/?server/?hub 参数；只走 hubEndpoint() 会返回 undefined，
     * 结果就是「登录成功但配置没拉到 → 0 菜单/0 页面，只剩总览壳」。这里用已解析的
     * server 绑定兜底同一个只读 /__modu/config 端点（单应用 /__modu/config 或多应用
     * /api/app/<appId>/__modu/config）。
     */
    const endpoint = released
      ? undefined
      : (hubEndpoint() ?? (binding.url ? configEndpointForServer(binding.url, binding.appId) : undefined));
    if (endpoint) {
      const config = await fetchHubConfig(endpoint);
      if (config) {
        const appId = typeof config.project?.id === "string" ? config.project.id : "hub";
        if (config.project) setAppForProject({ ...config.project, id: appId } as AppManifest);
        setConfigSource(new HubConfigSource(appId, config, getConfigSource()));
        hubMode = { appId, specs: config.pages.length };
        // 项目未声明数据源时，bootstrap 后续会补 builtin mock；但 HubConfigSource 的
        // datasources 快照是空数组，会覆盖掉。这里把它剔除，交给本地 store 兜底。
        if (config.datasources.length === 0) {
          // 见下方 hubMode 处理：HubConfigSource 对空数组返回 undefined
        }
      } else {
        /*
         * 不再只 warn 一行（2026-12-11 intake #3）：配置没到 = 菜单/页面全无，而用户此前
         * 看不到任何错误。失败原因进 `__moduBootError`（main.tsx 的启动诊断同一出口），
         * 首屏再由 App.tsx 的 banner 显示；这里保留 console.warn 给控制台取证。
         */
        const failure = hubConfigFailure();
        const detail = failure ? `${failure.endpoint}（${failure.reason}）` : endpoint;
        console.warn(`[modu] hub 配置拉取失败，回退本地库（业务台仍可用）：${detail}`);
        if (typeof window !== "undefined") {
          const scope = window as unknown as { __moduBootError?: string };
          scope.__moduBootError = `${scope.__moduBootError ?? ""}\n[config] 配置拉取失败：${detail}`.trim();
        }
      }
    }
  }

  if (projectMode && projectMode.issues.length > 0) {
    // 不静默：坏文件必须让人看见（曾把提案文件拷进 specs/ 导致页面凭空消失）
    console.warn(
      `[modu] 项目里有 ${projectMode.issues.length} 个文件未能加载：\n` +
        projectMode.issues
          .map((issue) => `  · ${issue.file}：${issue.reason}${issue.hint ? `（${issue.hint}）` : ""}`)
          .join("\n"),
    );
  }

  const result = projectMode
    ? { ...local, kind: "workspace" as const, appId: projectMode.appId, keys: projectMode.loaded.length }
    : hubMode
      ? { ...local, kind: "hub" as const, appId: hubMode.appId, keys: 4 }
      : local;

  resourceStore.hydrate();
  menuStore.hydrate();
  rbacStore.hydrate();
  catalogStore.hydrateExtras();
  specStore.hydrate();
  dataSourceStore.hydrate();
  // 项目模型 DSL（project-model-and-programmability.md）：业务数据建模声明
  // （项目模式来自 .modu/models.json；数据本体在项目 PGlite 库 modu_app schema，经迁移引擎落库）
  modelStore.hydrate();
  // L2 业务逻辑四键（business-logic.md §4）。2026-10-31 修复：此前漏了这行水合——
  // logicStore 全程是空 bundle，studio 项目模式下「应用引用了项目规则的测试工件提案」
  // 会被完整性校验误报（applyWithTests 的 validateProposalTests 读它取 bundle）。
  logicStore.hydrate();
  // workbench 侧：项目模型运行时（自动迁移 + 种子，project-model doc §2.5）。
  // 不 await：wasm 建库较慢（与 systemStore 同一先例）；状态经 modelsRuntimeStore 暴露，
  // pglite provider 会等待 ready 再放行 CRUD，避免首个请求撞上「表还没建」。
  if (BUILD_SURFACE === "workbench" && modelStore.list().length > 0) {
    void ensureModelRuntime();
  }
  // 内置 demo 数据源自动补齐：mock-orders 预设与信号联动模板都依赖它，
  // 缺失时 demo 查询会回退到默认 PG 源（invalid schema）—— 曾导致"表格无数据"
  if (!dataSourceStore.get(MOCK_DATA_SOURCE_ID)) {
    dataSourceStore.upsert(builtinMockDescriptor());
  }
  // AI 生成：供应商配置与会话（自有库 `ai` 键；密钥只存引用名）。
  // 版次裁剪（editions.md §3.1）：ai 是企业 feature——enterprise 构建守卫恒真、动态 import
  // 注册（core/ai 的唯一挂载点就在这里）；community 构建死分支折叠，core/ai 物理不在产物。
  if (BUILD_EDITION === "enterprise") {
    const { aiStore } = await import("../ai/store.ts");
    aiStore.hydrate();
  }
  // 系统管理骨架（workbench 项目自带）：打开 PGlite 库 → 迁移 → 播种 → 读全量。
  // 不 await：wasm 建库较慢，await 会拖住首屏；store 自己会在就绪后 emit，
  // 页面按 status 显示"加载中/就绪/失败"。**必须调用**——漏了就是系统管理页永远空表。
  if (BUILD_SURFACE === "workbench" && isSystemFeatureEnabled(getApp().features)) {
    void systemStore.hydrate({ appId: getApp().id });
  }
  // L1 平台骨架：用户/角色/组织/权限/会话（自有库 `iam` 键，与数据源无关）
  iamStore.hydrate();
  // 主题（theming.md）：必须在配置源切换之后（项目模式读 .modu/theme.json）、
  // React 渲染之前水合 —— 首屏就是正确主题，避免默认蓝闪一下再换色
  themeStore.hydrate();

  // 生成即登记：把已生成的资源页与低码页面注册成「可授权对象」，
  // 之后权限矩阵里就能看到它们（不是只有 8 条内置码）。
  // 订阅 resourceStore / specStore，资源增删时权限目录自动跟随。
  installPermissionRegistry({ iamStore, resourceStore, specStore, buildPermissionObjects });

  // 首次接入某个应用时补入内置页面 spec（已存在同 id 则不动，避免覆盖用户的修改）。
  // 只在 studio 播种：PRESETS 是编排预设（配置物），业务台只消费已发布的 spec，
  // 让 workbench 产物不带预置样例。动态 import 保证构建期不把它并进 workbench bundle。
  const appId = getApp().id;
  let seededSpecs = 0;
  // 只在「非项目模式」播种内置预设：
  //  - 项目模式（workspace/hub）的页面来自 `.modu/specs/`，播种会污染项目目录
  //    （曾把 handbook-counter / mock-orders 两个演示页写进每个新项目）；
  //  - 且预设里的 `!spec.app` 是「通用页」，对所有项目都成立，污染面更大。
  if (BUILD_SURFACE === "studio" && !projectMode) {
    const { PRESETS } = await import("../spec/presets.ts");
    seededSpecs = specStore.seed(PRESETS.filter((spec) => !spec.app || spec.app === appId));
  }

  if (import.meta.env.DEV || result.migrated > 0) {
    console.info(
      `[modu] 配置源=${result.kind} app=${result.appId} 键=${result.keys} 迁移=${result.migrated}`,
    );
  }

  return { ...result, seededSpecs };
}
