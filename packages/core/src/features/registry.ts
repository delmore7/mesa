/**
 * 平台功能模块注册表（docs/requirements/platform-feature-modules.md §3）。
 *
 * 为什么需要它：`project.json.features` 原来是一个**闭合 union + 静默忽略**——
 * 项目写 `"print"` 既不报错也不生效，而「平台提供的可拔插能力」需要一个可校验的清单：
 *   - 哪些 feature **已经编进这个二进制**（registry）；
 *   - 哪些 feature **存在但没编进来**（catalog）→ 报 `FEATURE_NOT_BUILT`，而不是静默失效。
 *
 * 三条纪律：
 *   1. 注册即「已编入」——未编入的模块不会执行注册代码，所以 registry 天然就是构建期清单；
 *   2. 同名唯一（重复注册直接抛错，与 programmability/registry 同一纪律）；
 *   3. 这里只放**声明**（贡献点），不放实现——实现住各自 feature 目录。
 */
import type { ReactElement } from "react";

/** 一个 feature 对平台的贡献点；只有这几类，不新开口子 */
export interface FeatureContributions {
  /** 侧栏/系统管理里的入口 */
  menus?: Array<{ path: string; title: string; permission?: string }>;
  /** 路由（组件在这里给类型，实际装配在各自 surface） */
  routes?: Array<{ path: string; component?: () => ReactElement }>;
  /** 命令 id（`commands.json` 里可用、命令插槽可调） */
  commands?: string[];
  /** 权限码（写进 iam 的可授予清单） */
  permissions?: string[];
  /** 数据表（迁移随 feature 开关走：启用才建表） */
  tables?: string[];
  /** 物料 type（物料也按 feature 归组，关掉就不出现在物料面板） */
  materials?: string[];
  /** 页面 spec id（平台内置页） */
  pages?: string[];
}

export interface FeatureModule {
  /** 稳定 id（出现在 `project.json.features` 里）；小写，`[a-z][a-z0-9-]*` */
  id: string;
  title: string;
  /** 文档与 check 提示用；不做运行时 semver 解析（0.x 阶段 YAGNI） */
  since?: string;
  requires?: {
    core?: string;
    features?: string[];
    /** 外部服务：optional=true 时允许缺省（degraded），否则 fail-closed */
    external?: Array<{ id: string; kind: string; optional?: boolean }>;
  };
  contributions: FeatureContributions;
}

const ID_RE = /^[a-z][a-z0-9-]*$/;
const featureRegistry = new Map<string, FeatureModule>();
/**
 * 版次裁剪（P5/P6）：`MODU_FEATURES=a,b` 时只注册白名单内的 feature。
 * 注意这是**启动期裁剪**，不是 tree-shaking：代码仍在二进制里，只是不注册/不可启用。
 * 构建期物理裁剪已于 2026-11-18 落地（L145，docs/requirements/editions.md）——
 * 前端 BUILD_EDITION 三元 DCE + server enterpriseSurface seam stub 替换 + 本开关运行时兜底
 * 三层叠加；server 侧 ceiling 在 modu-server/src/edition.ts（cli.ts 分发前求交）。不要让本开关冒充「代码没编进去」。
 */
const disabledFeatures = new Set<string>();
const featureAllowlist = (() => {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  const raw = env.MODU_FEATURES;
  if (raw === undefined) return null;
  return new Set(raw.split(",").map((item) => item.trim()).filter(Boolean));
})();

/** 定义并返回一个 feature（纯类型助手，不注册——便于测试与复用） */
export function defineFeature(spec: FeatureModule): FeatureModule {
  if (!ID_RE.test(spec.id)) throw new Error(`feature id 非法：${spec.id}（只允许小写字母开头的 [a-z0-9-]）`);
  return spec;
}

/** 注册（顺序无关；重复即抛错） */
export function registerFeature(module: FeatureModule): void {
  defineFeature(module);
  if (featureRegistry.has(module.id)) throw new Error(`feature 重复注册：${module.id}`);
  if (featureAllowlist && !featureAllowlist.has(module.id)) {
    disabledFeatures.add(module.id);
    return;
  }
  featureRegistry.set(module.id, module);
}

/** 被 MODU_FEATURES 版次白名单裁掉的 feature（与「没编进来」区分） */
export function isFeatureDisabled(id: string): boolean {
  return disabledFeatures.has(id);
}

export function hasFeature(id: string): boolean {
  return featureRegistry.has(id);
}

export function getFeature(id: string): FeatureModule | undefined {
  return featureRegistry.get(id);
}

/** 已编入本二进制的 feature（稳定排序，便于输出与快照） */
export function listFeatures(): FeatureModule[] {
  return [...featureRegistry.values()].sort((a, b) => a.id.localeCompare(b.id));
}
