/**
 * 驾驶舱六面的视图类型（N 卡 R2-B B2）。
 *
 * 类型放 core、数据由 sidecar（`modu-server/src/cockpitData.ts`）产出，理由很实际：
 * 这些结构是**前后端契约**，而驾驶舱是只读面——一旦「后端少算一个字段」，
 * 页面会安静地显示一个空表（看起来像「项目里没有页面」），而不是编译不过。
 *
 * 只读面的三条自我约束（写进类型而不是文档，因为类型会被人读到）：
 *   1. **不含凭据**：数据源只报 `hasCredential`（引用名是否存在），绝不返回引用名本身、
 *      更不返回值；IAM 只报权限码，不报 `passwordHash`（文件里本来也没有）。
 *   2. **不含业务页面**：驾驶舱自己的路由是 `/cockpit/*`，六面之外不渲染任何一页 `specs/`。
 *   3. **不猜**：读不出来的文件进 `problems`，对应条目标 `broken`，而不是当它不存在。
 */

/** 六面（导航顺序即此顺序） */
export const COCKPIT_SECTIONS = ["overview", "pages", "logic", "data", "permissions", "release"] as const;
export type CockpitSection = (typeof COCKPIT_SECTIONS)[number];

export const COCKPIT_SECTION_LABEL: Record<CockpitSection, string> = {
  overview: "项目总览",
  pages: "页面树",
  logic: "规则与测试",
  data: "数据与模型",
  permissions: "权限矩阵",
  release: "发布检查",
};

/** 检查结论：`ok` 可发布 / `warn` 能发但要认 / `fail` 挡住 */
export type CheckStatus = "ok" | "warn" | "fail";

export interface CockpitCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  /** 出问题时去哪看（文件路径或命令），没有就空 */
  hint?: string;
}

export interface CockpitProjectManifest {
  id: string;
  name?: string;
  title?: string;
  auth?: string;
  shell?: string;
  features?: string[];
  /** 项目根（绝对路径）：只给本机用，驾驶舱绑定的是单个项目 */
  dir: string;
  /** 业务端地址（启动时 `--workbench <hub 地址>` 显式给出；没有就不显示入口） */
  workbenchUrl?: string;
}

/** 「下一步」不是一句形容词：要么能跳到某个面，要么给一条可复制的命令 */
export interface CockpitNextStep {
  text: string;
  /** 点击后跳到哪个面（`changes` 不是六面之一，是导航里的第七项） */
  section?: CockpitSection | "changes";
  /** 需要复制到终端的命令（不自动执行） */
  command?: string;
  severity?: CheckStatus | "info";
}

/** 项目推进的四个阶段（与原型一致：接入数据 → 生成页面 → 配置规则 → 权限与发布） */
export interface CockpitProgressStage {
  id: "data" | "pages" | "logic" | "release";
  label: string;
  status: "done" | "active" | "todo" | "blocked";
  detail: string;
}

export interface CockpitOverview {
  project: CockpitProjectManifest;
  counts: {
    pages: number;
    menus: number;
    datasources: number;
    models: number;
    rules: number;
    machines: number;
    commands: number;
    integrations: number;
    tests: number;
    proposals: number;
  };
  proposals: {
    total: number;
    pending: number;
    approved: number;
    applied: number;
    broken: number;
  };
  /** 「下一步」建议（按优先级排；每条都是可执行的下一步，不是形容词） */
  nextSteps: CockpitNextStep[];
  /** 四阶段进度（总览的顶部轨道） */
  progress: CockpitProgressStage[];
  health: CockpitCheck[];
  /** 最近变更（来自 `.modu/audit/*.jsonl` 的合并视图，倒序） */
  recent: Array<{ ts: string; action: string; actor: string; summary: string }>;
  /** 登记的环境（prod 不在表里：它是项目自身） */
  envs: Array<{ name: string; dir: string; appId: string; exists: boolean }>;
}

/** 页面条目（页面树的一行） */
export interface CockpitPageEntry {
  id: string;
  title: string;
  /** workbench 的入口路由（`#/pages/<id>`） */
  route: string;
  group?: string;
  /** 元素个数（「这个页面有多重」的唯一客观指标） */
  elements: number;
  /** 是否已挂菜单（没挂 = 没有入口，工作台上点不到） */
  menuAttached: boolean;
  /** 项目文件路径（`.modu/specs/<id>.json`），提案的 target 就用它 */
  target: string;
  /** 当前内容摘要（提案的 beforeHash 直接取它，浏览器不自己算） */
  hash: string | null;
  /** 校验问题（非空即 broken） */
  problems: string[];
  /** 按物料类型统计（只读预览用；不含属性值，避免把页面内容搬进驾驶舱） */
  elementTypes?: Array<{ type: string; count: number }>;
  /** 页面描述（spec.description；给详情抽屉用） */
  description?: string;
}

export interface CockpitPages {
  pages: CockpitPageEntry[];
  problems: string[];
  /** 没有 route 也能被 `#/pages/<id>` 直接访问；这里只提示「菜单里没有入口」的那些 */
  unlinked: string[];
}

export interface CockpitLogicEntry {
  id: string;
  kind: "rule" | "machine" | "command" | "integration" | "schedule";
  name: string;
  enabled: boolean;
  /** 摘要：规则的条件数 / 状态机的状态数 / 命令的写动作数 */
  detail: string;
  problems: string[];
  /** 只读语义摘要：条件/动作的可读短句（确定性渲染，不是自然语言编辑） */
  conditions?: string[];
  actions?: string[];
}

export interface CockpitTestEntry {
  file: string;
  /** 归属页面或逻辑（从文件名/内容推断；推不出就空） */
  owner?: string;
  cases: number;
  /** 最近一次运行结果（没有运行记录时为 undefined，别显示成「通过」） */
  lastRun?: { at: string; passed: number; failed: number };
}

export interface CockpitLogic {
  entries: CockpitLogicEntry[];
  tests: CockpitTestEntry[];
  problems: string[];
  /** 测试运行记录存放位置（不存在时说清「还没跑过」） */
  testRunFile: string | null;
}

export interface CockpitDatasource {
  id: string;
  kind: string;
  label?: string;
  readOnly: boolean;
  enabled: boolean;
  /** 只报「引用是否存在」，不返回引用名（引用名本身也可能泄漏部署结构） */
  hasCredential: boolean;
  /** 描述符是否通过校验（与 `modu check` 同一判定） */
  problems: string[];
}

export interface CockpitModel {
  id: string;
  table: string;
  fields: number;
  relations: number;
  /** 字段名清单（不含类型细节，够人核对） */
  fieldNames: string[];
  /** 字段明细（数据与模型详情抽屉用；只读） */
  fieldDetails?: Array<{ name: string; type?: string; required?: boolean; note?: string }>;
  /** 关系明细（目标模型/字段；只读） */
  relationDetails?: Array<{ name?: string; to?: string; kind?: string }>;
  problems: string[];
}

export interface CockpitData {
  datasources: CockpitDatasource[];
  models: CockpitModel[];
  problems: string[];
}

/**
 * 矩阵格的**数据范围**档位（五档）。
 *
 * 为什么在这里重述而不是 `import type { DataScope } from "../iam/model.ts"`：
 * cockpit/types.ts 是**零 import** 的契约文件（`check:boundaries` R6b 的闭包判据靠这一点），
 * 而档位取值集合必须与服务端 `iam/model.ts` 逐字一致——所以这里把它当契约字面量写死，
 * 并在 `verify:changeset` 里断言两边相等（不一致就红，不靠人眼）。
 */
export const COCKPIT_DATA_SCOPES = ["self", "own_org", "own_org_subtree", "tenant", "custom"] as const;
export type CockpitDataScope = (typeof COCKPIT_DATA_SCOPES)[number];

/** 矩阵的一格 = 该「角色 × 权限码」的授予情况 + 数据范围（铁律 7：范围挂在这里，不进 casbin） */
export interface CockpitMatrixCell {
  granted: boolean;
  /**
   * 该授予的数据范围档位。
   *
   * 省略的两种情况：① 未授予（`granted: false`）；② 通配授予（`wildcard: true`，超管的 `*`）——
   * 通配没有「角色 × 权限码」这一行可依附，运行时按 `auth.ts` 的缺省档（tenant）走。
   * 把「没有档位」和「tenant」分成两种表达，矩阵才不会把缺省说成配置。
   */
  dataScope?: CockpitDataScope;
  /** `custom` 档的组织 id 列表（来自 iam.json 的 orgs） */
  scopeOrgIds?: string[];
  /** 通配授予：这一格不是逐条授予得来的，是 `*` 覆盖到的 */
  wildcard?: boolean;
}

/** 权限矩阵的一行 = 一个权限码（三类对象分开表达，不混成「页面 × 动作」一张表） */
export interface CockpitMatrixRow {
  permission: string;
  label: string;
  /**
   * 三类对象（AGENTS.md 2.3 v2.6①）：
   *   `page` 页面可见性 / `resource` 数据源资源动作 / `config` 系统页动作（平台管理五页）。
   */
  kind: "page" | "resource" | "config";
  /** 动作：资源 read 与 update 分开成两行（格）；**不生成 delete 类**（v2.6②） */
  action: "read" | "update" | "write";
  /**
   * 平台管理页（用户/角色/菜单/字典/审计）：**可授权、不可编排**。
   *
   * 这五页是 spec 化的有界例外（任务卡 §2.1 影响 4）：它们由骨架 React 实现，
   * 不出现在页面树里，所以「编排」对它们没有意义——矩阵必须显式标出来，
   * 否则实施会去找一个不存在的编排入口。
   */
  orchestratable: boolean;
  /** 被授予的客体：页面 id（`page`）或资源 id `<schema>.<table>`（`resource`）；系统页为 undefined */
  object?: string;
  /**
   * 资源 `update` 行：项目当前**是否真的允许写这个资源**。
   *
   * 判据复用现有实现，不在这里另立标准：kind ∈ `WRITABLE_DATA_SOURCE_KINDS`
   * （`packages/core/src/datasources/operations.ts`，只读引用）+ 描述符 `writable: true`
   * 且非 `readOnly` + `writableResources`（若声明）包含该资源——与 `dataProxy.write()` 的写网关同一套。
   * 为 false 时 UI 必须禁用这一格（「不展示不可执行的动作」的同一纪律）。
   */
  writable?: boolean;
  /** 不可写时的人读原因（缺省宿主 / 非自有库 kind / 未开写白名单） */
  writeHint?: string;
  /** 角色 id → 这一格（授予 + 数据范围） */
  roles: Record<string, CockpitMatrixCell>;
}

export interface CockpitPermissions {
  roles: Array<{ id: string; code: string; name: string; permissions: number }>;
  users: Array<{ id: string; username: string; nickname?: string; roles: string[] }>;
  rows: CockpitMatrixRow[];
  problems: string[];
  /** 覆盖告警：有页面但没有任何角色能读 / 有角色但一条权限都没有 */
  warnings: string[];
  /**
   * 组织清单（`custom` 档的候选来源）。
   *
   * 为什么整份给前端：范围编辑要在浏览器里拼候选 `iam.json`，而 `scopeOrgIds`
   * 的合法值只有 IAM 里的组织 id（矩阵是视图，不是第二套存储——窄例外 5③）。
   */
  orgs: Array<{ id: string; name: string; code?: string; parentId?: string | null }>;
  /**
   * 项目的 `auth` 档（`org` / `password` / `none`）。
   *
   * `password` 无组织语义（强制全量）、`none` 全放行——这两种档下范围选择器必须禁用
   * （studio-cockpit.md §4.4：矩阵 UI 要显示当前档位并禁用无意义的范围选择）。
   */
  authMode: string;
  /** auth 非 org 时的人读说明（为什么这一档数据范围不生效） */
  authNote?: string;
  /**
   * `iam.json` 的原文（文件里本来就没有凭据字段，服务端也校验过不许出现）。
   *
   * 为什么整份给前端：矩阵编辑（R3 C1）要在浏览器里拼出**候选 iam.json**，
   * 而候选必须是完整文件（`admin iam set` 是整体替换语义）。只给矩阵行是不够的——
   * orgs / userRoles 这些不改动的内容也得原样带回去。
   */
  iam: Record<string, unknown> | null;
  /** 当前 `iam.json` 的内容摘要（提案的 beforeHash 直接用它，浏览器不自己算） */
  iamHash: string | null;
}

export interface CockpitRelease {
  /** 六项检查（顺序固定：配置 → 迁移 → 未审变更 → 规则用例 → 权限覆盖 → 只读保护） */
  checks: CockpitCheck[];
  /** 全部非 fail 才为 true */
  ready: boolean;
  /** 挡住发布的项数 */
  blocking: number;
  /** 版本记录（`.modu/releases.json`，没有则 null） */
  version: { version: string; at: string; note?: string } | null;
}

/** 物料契约（只读；属性面板由 props JSON Schema 生成，不硬编码字段） */
export interface CockpitMaterial {
  name: string;
  title: string;
  category: string;
  description: string;
  props: unknown;
  events: Array<{ name: string; description: string; payload?: string }>;
  slots: Array<{ name: string; description: string }>;
  refineBacked: boolean;
}

export interface CockpitCatalog {
  materials: CockpitMaterial[];
  computed: string[];
}

/** 单页详情（设计器加载用）：spec + 提案 target/beforeHash */
export interface CockpitPageDetail {
  id: string;
  title: string;
  target: string;
  hash: string | null;
  spec: Record<string, unknown>;
  problems: string[];
}

/** 一次快照：六面全给（项目配置总量小；一个请求比六个请求更好排查） */
export interface CockpitSnapshot {
  generatedAt: string;
  overview: CockpitOverview;
  pages: CockpitPages;
  logic: CockpitLogic;
  data: CockpitData;
  permissions: CockpitPermissions;
  release: CockpitRelease;
  /** 整体读取问题（文件坏了、目录缺失等），不阻断其它面 */
  problems: string[];
}

/** sidecar 的错误信封（与提案端点同一套错误码） */
export interface CockpitError {
  ok: false;
  error: string;
  problems?: string[];
}

/**
 * 同一目标上的未应用提案（draft/submitted/approved）撞车。
 *
 * 为什么要标出来：beforeHash 让第二份**应用不起来**，但那要等到 CLI 才看得见。
 * 两份提案各自都是「按当时的文件内容生成的」，先应用的那份一改文件，
 * 另一份的基线就作废——审批人看到第二份「已批准」会以为它也能落地。
 * 更早发现（提交期拒 + 列表标出来）比让最后一道门独扛。
 */
export interface CockpitProposalConflict {
  /** 撞车的目标文件（`.modu/` 相对路径） */
  target: string;
  /** 同一目标上的其它未应用提案 id（不含自己） */
  with: string[];
  /**
   * 覆盖式目标：整份配置文件（`.modu/<name>.json`，所有对象在同一个文件里，
   * 如 `menus.json` / `iam.json` / `datasources.json`）。这类目标上两份提案**互斥**——
   * 后应用的必须把前一份的改动重进来，否则就是整文件覆盖。
   */
  overwrite: boolean;
}

/**
 * 提案列表的一行（sidecar 的 `ProposalSummary` 与之同形）。
 *
 * 放在这里而不是各写一份：驾驶舱要按 `broken` 标红、按 `status` 分组、按 `conflicts` 标撞车，
 * 后端少给一个字段在运行时表现为「所有提案都不标红」，很难发现。
 */
export interface CockpitProposalSummary {
  id: string;
  title: string;
  status: string;
  createdAt: string;
  author: { kind: string; id: string };
  itemCount: number;
  kinds: string[];
  broken: boolean;
  problems: string[];
  /** 这份提案碰的目标文件（去重后） */
  targets: string[];
  /** 与哪些未应用提案打了同一个目标（空数组 = 没撞车） */
  conflicts: CockpitProposalConflict[];
}
