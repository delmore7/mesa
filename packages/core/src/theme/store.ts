/**
 * 主题 store：解析链 + 持久化 + 订阅（theming.md §7）。
 *
 * 取值优先级（上级出现即整体生效，未出现的字段向下继承）：
 *   1. 运行时注入 `window.__MODU_ENV__.__MODU_THEME__`（JSON；宿主/实施方换肤，不重新构建）
 *   2. 存储键 `theme`（非项目模式 = 本地库；项目模式 = `.modu/theme.json`，由 ConfigSource 映射）
 *   3. manifest 快捷方式（`logo` / `accentColor`，仅映射 brand.logo 与 colors.primary）
 *   4. 内置默认（preset default）
 *
 * 写通道：`apply()` 写存储键 —— 非项目模式落本地库（铁律 1：modu 配置只存自有存储）；
 * 项目模式经 WorkspaceConfigSource 落 `.modu/theme.json`（随项目走、发布内联）。
 * workbench（hub 源）只读，apply 不会落地 —— 与「业务台不改配置」一致。
 */
import { useSyncExternalStore } from "react";

import { getApp } from "../apps/store.ts";
import { getConfigSource } from "../config/configSource.ts";
import { parseThemeSpec } from "./spec.ts";
import { resolveThemeTokens, type ThemeSpec, type ThemeTokens } from "./tokens.ts";

/** 内置默认主题（= 外壳改造前的现状视觉，P0 等值重构的锚点） */
/**
 * 平台默认主题（P3，2026-11-04）：语义色仍是 antd 默认（由项目 accentColor 覆盖主色），
 * 排版/布局/表面取 `editorial` 档 —— 标题/品牌位用衬线，正文 13px，纸底，壳 224/56。
 * 改这里等于改所有未写 `.modu/theme.json` 的项目的视觉；见 theming.md D7 v1.1。
 */
export const DEFAULT_THEME_SPEC: ThemeSpec = { version: 1, preset: "default", typography: "editorial", layout: "editorial" };

export interface ThemeSnapshot {
  spec: ThemeSpec;
  tokens: ThemeTokens;
}

/** scaffold/parseManifest 的缺省 logo 占位符：视为「未设置」，让位给平台级/内置标识 */
const LOGO_PLACEHOLDER = "🧩";

function isHex(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value);
}

/** 来源 1：运行时注入（env.js / 嵌入宿主；与 __MODU_BRAND__ 同通道） */
export function readRuntimeTheme(): ThemeSpec | undefined {
  if (typeof window === "undefined") return undefined;
  const env = (window as unknown as { __MODU_ENV__?: Record<string, string> }).__MODU_ENV__;
  const raw = env?.__MODU_THEME__;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = parseThemeSpec(JSON.parse(raw) as unknown);
    if (!parsed) console.warn("[modu] __MODU_THEME__ 注入内容非法，已忽略（回存储/默认主题）");
    return parsed;
  } catch {
    console.warn("[modu] __MODU_THEME__ 不是合法 JSON，已忽略");
    return undefined;
  }
}

/** 来源 2：存储键（本地库 / 项目 theme.json，由 ConfigSource 统一映射） */
export function readStoredTheme(): ThemeSpec | undefined {
  try {
    return parseThemeSpec(getConfigSource().read("theme"));
  } catch {
    return undefined;
  }
}

/**
 * 来源 2b：浏览器本地主题覆盖（演示版可写通道）。
 *
 * serve --dist / hub 模式下 `.modu/` 是只读快照，ConfigSource.write 不会落盘；
 * 主题切换是演示的一部分，所以把用户当前选择按「项目 id」存进 localStorage，
 * 优先级在运行期注入之后、项目 theme.json 之前；刷新/重启仍保持。生产配置仍以
 * `.modu/theme.json` 为准（删除本地覆盖即可回到项目主题）。
 */
function themeOverrideKey(): string {
  try {
    return `modu.theme.override.${getApp().id ?? "default"}`;
  } catch {
    return "modu.theme.override.default";
  }
}

export function readLocalThemeOverride(): ThemeSpec | undefined {
  try {
    const raw = localStorage.getItem(themeOverrideKey());
    if (!raw) return undefined;
    return parseThemeSpec(JSON.parse(raw) as unknown);
  } catch {
    return undefined;
  }
}

/**
 * 来源 3：manifest 快捷方式合并（仅映射 brand.logo 与 colors.primary，theming.md §7）。
 *
 * `🧩` 是 scaffold/parseManifest 的缺省占位（不是用户选择），视为未设置。
 */
export function mergeManifestTheme(spec: ThemeSpec, app: { accentColor?: string; logo?: string }): ThemeSpec {
  /**
   * 主色：manifest 的 accentColor 是**快捷方式**，只在主题本身没有配色意图时生效。
   *
   * 「有配色意图」= 显式写了 colors（任一键）或选了非 default 的 preset。
   * 否则会踩这个坑：主题只写了 `preset: "cyan"`，而内置应用 org 的 accentColor
   * 仍是 `#1677ff` → 主色被快捷方式拉回默认蓝，切 preset 看起来「没生效」（实测踩过）。
   */
  const hasColorIntent =
    Boolean(spec.colors && Object.keys(spec.colors).length > 0) || (spec.preset ?? "default") !== "default";
  const primary =
    spec.colors?.primary ??
    (!hasColorIntent && isHex(app.accentColor) ? app.accentColor : undefined);
  // logo 同理：只有主题没给 logo 时才回落到 manifest（🧩 是占位，不算用户选择）
  const logo =
    spec.brand?.logo ??
    (app.logo && app.logo !== LOGO_PLACEHOLDER ? app.logo : undefined);
  return {
    ...spec,
    ...(primary ? { colors: { ...spec.colors, primary } } : {}),
    ...(logo ? { brand: { ...spec.brand, logo } } : {}),
  };
}

class ThemeStore {
  private spec: ThemeSpec = DEFAULT_THEME_SPEC;
  private listeners = new Set<() => void>();
  /**
   * 快照必须**身份稳定**：`useSyncExternalStore` 每次渲染都调 getSnapshot，
   * 若每次新建对象 → React 判定「快照一直变」→ 无限重渲染（实测 React #185）。
   * 因此只在 spec 变化时重建，读侧永远返回同一个引用。
   */
  private snapshot: ThemeSnapshot = {
    spec: DEFAULT_THEME_SPEC,
    tokens: resolveThemeTokens(DEFAULT_THEME_SPEC),
  };

  /** bootstrap 里、React 渲染前调用（保证首屏就是正确主题） */
  hydrate(): void {
    this.spec = readRuntimeTheme() ?? readLocalThemeOverride() ?? readStoredTheme() ?? DEFAULT_THEME_SPEC;
    this.rebuild();
  }

  private rebuild(): void {
    this.snapshot = {
      spec: this.spec,
      tokens: resolveThemeTokens(mergeManifestTheme(this.spec, getApp())),
    };
    this.emit();
  }

  getSnapshot(): ThemeSnapshot {
    return this.snapshot;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 应用新主题（外观设置页「校验 → diff → 应用」的最后一步）：写存储 + 通知 */
  apply(next: ThemeSpec): void {
    this.spec = next;
    try {
      getConfigSource().write("theme", next);
    } catch (error) {
      console.warn("[modu] 主题写入失败（仅本次会话生效）：", error);
    }
    try {
      localStorage.setItem(themeOverrideKey(), JSON.stringify(next));
    } catch {
      // 无 localStorage（极少数嵌入环境）：仍保留本次会话生效
    }
    this.rebuild();
  }

  /** 回默认（= 删配置的语义，但落一份显式默认值，git diff 友好） */
  reset(): void {
    this.apply(DEFAULT_THEME_SPEC);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

export const themeStore = new ThemeStore();

export function useTheme(): ThemeSnapshot {
  return useSyncExternalStore(
    (listener) => themeStore.subscribe(listener),
    () => themeStore.getSnapshot(),
    () => themeStore.getSnapshot(),
  );
}
