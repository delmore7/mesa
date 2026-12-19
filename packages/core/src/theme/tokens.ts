/**
 * 主题 token 的单一事实源（theming.md D1）。
 *
 * 本文件必须保持 **Node 可 import**（verify:theme / modu check --project 直接跑它）：
 * 不碰 window、不在模块顶层读 import.meta.env。
 *
 * 双通道：token 从这里出发，同时下发
 *  ① antd ConfigProvider theme（见 theme/apply.tsx 的 buildAntdTheme）
 *  ② CSS 变量 --modu-*（见 theme/apply.tsx 的 cssVariables）
 * 两条通道由同一份 ThemeTokens 产出，**不允许出现第三处色值来源**。
 */

/** 内置 preset 白名单（theming.md §6.2；新增 preset 只改本文件常量表） */
export type ThemePreset = "default" | "cyan" | "violet";
export const THEME_PRESETS: readonly ThemePreset[] = ["default", "cyan", "violet"];

/** 圆角档位（theming.md D7：token 级风格，不做布局形态切换） */
export type ThemeRadius = 2 | 6 | 10;
export const THEME_RADII: readonly ThemeRadius[] = [2, 6, 10];

/** 密度档位：compact → antd componentSize "small"；comfortable 为 default 的别名 */
export type ThemeDensity = "compact" | "default" | "comfortable";
export const THEME_DENSITIES: readonly ThemeDensity[] = ["compact", "comfortable", "default"];

/** 阴影档位（v2.12）：none / sm（卡片轻阴影）/ md（悬浮层） */
export type ThemeShadow = "none" | "sm" | "md";
export const THEME_SHADOWS: readonly ThemeShadow[] = ["none", "sm", "md"];

/**
 * 排版档位（P3，2026-11-04）。白名单字符串，不是自由字体/字号配置：
 *   default   = 现状（UI 字体同时用于正文与标题）
 *   editorial = 标题/品牌位用衬线（宋体栈），正文仍是 UI 字体；baseSize 13
 * 只切 token，不接受任意 CSS（theming.md D3/D7）。
 */
export type ThemeTypography = "default" | "editorial";
export const THEME_TYPOGRAPHIES: readonly ThemeTypography[] = ["default", "editorial"];

/**
 * 布局档位（P3）。两档的尺寸都是固定 token（224/56/24），
 * 不做任意像素配置，也不做「侧栏 ↔ 顶栏」的形态切换。
 */
export type ThemeLayout = "antd-pro" | "editorial";
export const THEME_LAYOUTS: readonly ThemeLayout[] = ["antd-pro", "editorial"];

/** 语义五色（spec 可配；缺省从 preset 继承） */
export interface ThemeColors {
  primary: string;
  success: string;
  warning: string;
  error: string;
  info: string;
}

/** 表面五色（spec 可配；缺省从 preset 继承） */
export interface ThemeSurfaces {
  layoutBg: string;
  containerBg: string;
  siderBg: string;
  headerBg: string;
  border: string;
}

/** 品牌位（logo 两级预留的「项目级」，theming.md D5） */
export interface ThemeBrand {
  /** 品牌名；缺省走 brand.ts 既有三级解析（项目名 → __MODU_BRAND__ → Modu） */
  name?: string;
  /** emoji / 短文本（≤ 8 字符） */
  logo?: string;
  /** 内联图片（data:image/svg+xml 或 data:image/png，≤ 64KB） */
  logoUrl?: string;
}

/** ThemeSpec v1（theming.md §4；可序列化、可 diff、走「校验 → diff → 应用」） */
/**
 * 项目顶栏/侧栏皮肤（可选，project theme.json → ShellHeader / ShellSider）。
 *
 * 为什么单列一块而不是塞进 brand：brand 管「我是谁」，chrome 管「顶栏长什么样」。
 * 全部是静态可校验字段，不接受 JSX / CSS 字符串（theming.md D1、铁律 4）。
 * 缺省时外壳行为与平台默认逐像素一致，老项目零迁移。
 */
export interface ThemeChrome {
  /** 顶栏右上环境标签，如「原型演示」；不写则不显示 */
  envTag?: string;
  /** 通知铃铛角标数字；0 不显示角标 */
  noticeCount?: number;
  /** 头像内文字（1-2 字），如「张」 */
  avatarText?: string;
  /** 头像右侧用户名 */
  userName?: string;
  /** 用户名下的角色副标题 */
  userRole?: string;
  /** 侧栏底部说明文字（原型的版本/日期行） */
  siderFooter?: string;
  /** 隐藏平台调试工具（请求日志 / 数据源状态 / 应用切换） */
  hideDebugTools?: boolean;
  /** 折叠按钮移到顶栏左侧，并隐藏侧栏底部折叠按钮 */
  collapseInHeader?: boolean;
}

export interface ThemeSpec {
  version: 1;
  preset?: ThemePreset;
  colors?: Partial<ThemeColors>;
  surfaces?: Partial<ThemeSurfaces>;
  radius?: ThemeRadius;
  density?: ThemeDensity;
  /** 阴影档位（v2.12，缺省 none = 旧视觉） */
  shadow?: ThemeShadow;
  typography?: ThemeTypography;
  layout?: ThemeLayout;
  brand?: Partial<ThemeBrand>;
  chrome?: ThemeChrome;
}

/** 解析后的完整 token 集（所有字段都已填实，外壳/组件直接消费） */
export interface ThemeTokens {
  preset: ThemePreset;
  colors: ThemeColors;
  surfaces: ThemeSurfaces;
  radius: ThemeRadius;
  density: ThemeDensity;
  shadow: ThemeShadow;
  typography: {
    preset: ThemeTypography;
    uiFont: string;
    displayFont: string;
    monoFont: string;
    baseSize: number;
  };
  layout: {
    preset: ThemeLayout;
    siderWidth: number;
    headerHeight: number;
    contentPadding: number;
  };
  brand: ThemeBrand;
  /**
   * 固定常量（**不进 spec**，theming.md D6：spec 只收品牌决策，不收派生值）：
   * 文本三级与代码块色。antd 派生色保持一致，避免用户配出坏对比度。
   */
  text: { primary: string; secondary: string; tertiary: string };
  codeBg: string;
  codeBorder: string;
  /** 登录页背景（渐变字符串） */
  loginBg: string;
}

/** 排版档位的固定字体栈（不含用户输入，白名单外不可达） */
const UI_FONT =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
const DISPLAY_FONT_EDITORIAL = '"Songti SC", "Noto Serif SC", "Source Han Serif SC", Georgia, serif';
const MONO_FONT = '"SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace';

export const TYPOGRAPHY_DEFAULTS: Record<ThemeTypography, { displayFont: string; baseSize: number }> = {
  default: { displayFont: UI_FONT, baseSize: 14 },
  editorial: { displayFont: DISPLAY_FONT_EDITORIAL, baseSize: 13 },
};

export const LAYOUT_DEFAULTS: Record<ThemeLayout, { siderWidth: number; headerHeight: number; contentPadding: number }> = {
  "antd-pro": { siderWidth: 224, headerHeight: 56, contentPadding: 24 },
  editorial: { siderWidth: 224, headerHeight: 56, contentPadding: 24 },
};

/** editorial 布局的表面色（纸底）；antd-pro 沿用上面的中性灰。 */
export const EDITORIAL_SURFACES: ThemeSurfaces = {
  layoutBg: "#f3f1ea",
  containerBg: "#fffdf8",
  siderBg: "#fffdf8",
  headerBg: "#fffdf8",
  border: "#e3dfd3",
};

/** 各 preset 的语义色默认值（颜色维度仍与 P0 现状逐值对齐） */
export const PRESET_DEFAULTS: Record<ThemePreset, { colors: ThemeColors; radius: ThemeRadius }> = {
  default: {
    colors: {
      primary: "#1677ff",
      success: "#52c41a",
      warning: "#faad14",
      error: "#ff4d4f",
      info: "#1677ff",
    },
    radius: 6,
  },
  cyan: {
    colors: {
      primary: "#13c2c2",
      success: "#52c41a",
      warning: "#faad14",
      error: "#ff4d4f",
      info: "#13c2c2",
    },
    radius: 6,
  },
  violet: {
    colors: {
      primary: "#722ed1",
      success: "#52c41a",
      warning: "#faad14",
      error: "#ff4d4f",
      info: "#722ed1",
    },
    radius: 6,
  },
};

/** 表面色的中性默认（`layout: "antd-pro"` 用；editorial 用下面的纸底） */
export const DEFAULT_SURFACES: ThemeSurfaces = {
  layoutBg: "#f5f7fa",
  containerBg: "#ffffff",
  siderBg: "#ffffff",
  headerBg: "#ffffff",
  border: "#f0f0f0",
};

export const LAYOUT_DEFAULT_SURFACES: Record<ThemeLayout, ThemeSurfaces> = {
  "antd-pro": DEFAULT_SURFACES,
  editorial: EDITORIAL_SURFACES,
};

/** 文本色/代码块色/登录背景：固定常量，不进 spec（theming.md D6） */
export const FIXED_TOKENS = {
  text: { primary: "rgba(0, 0, 0, 0.88)", secondary: "rgba(0, 0, 0, 0.65)", tertiary: "rgba(0, 0, 0, 0.45)" },
  codeBg: "#f6f8fa",
  codeBorder: "#eaeef2",
  loginBg: "linear-gradient(135deg, #f0f5ff 0%, #f9f0ff 100%)",
} as const;

/** 空品牌位（所有字段缺省 → 消费方走各自的兜底链） */
const EMPTY_BRAND: ThemeBrand = {};

/**
 * 把（可能只有部分字段的）ThemeSpec 解析成完整 ThemeTokens。
 *
 * 规则：preset 给整套默认 → spec 显式字段覆盖。纯函数，Node 可断言。
 */
export function resolveThemeTokens(spec: ThemeSpec): ThemeTokens {
  const preset: ThemePreset = spec.preset ?? "default";
  const base = PRESET_DEFAULTS[THEME_PRESETS.includes(preset) ? preset : "default"];
  // 缺省 = editorial（P3 平台默认）；显式写 "default" 才回旧视觉。
  const typography: ThemeTypography = THEME_TYPOGRAPHIES.includes(spec.typography as never)
    ? (spec.typography as ThemeTypography)
    : "editorial";
  const layout: ThemeLayout = THEME_LAYOUTS.includes(spec.layout as never)
    ? (spec.layout as ThemeLayout)
    : "editorial";
  const typeBase = TYPOGRAPHY_DEFAULTS[typography];
  return {
    preset,
    colors: { ...base.colors, ...spec.colors },
    surfaces: { ...LAYOUT_DEFAULT_SURFACES[layout], ...spec.surfaces },
    radius: spec.radius ?? base.radius,
    density: spec.density ?? "default",
    shadow: THEME_SHADOWS.includes(spec.shadow as never) ? (spec.shadow as ThemeShadow) : "none",
    typography: {
      preset: typography,
      uiFont: UI_FONT,
      displayFont: typeBase.displayFont,
      monoFont: MONO_FONT,
      baseSize: typeBase.baseSize,
    },
    layout: {
      preset: layout,
      ...LAYOUT_DEFAULTS[layout],
    },
    brand: { ...EMPTY_BRAND, ...spec.brand },
    ...FIXED_TOKENS,
  };
}
