/**
 * ThemeSpec v1 的解析与校验（theming.md §4）。
 *
 * 本文件必须保持 **Node 可 import**：verify:theme、`modu check --project`、
 * project-build（发布前校验）复用**同一个校验器**，保证「编辑器/CLI/打包」三处判定一致。
 *
 * 分工：
 *  - `parseThemeSpec`：容错解析（与 parseManifest 同一原则：缺字段给安全默认，
 *    坏字段**整体拒绝**返回 undefined → 调用方回默认主题，绝不因脏主题白屏）。
 *  - `validateTheme`：详细校验（错误/警告逐条列出），给外观设置页与 CLI 门禁用。
 */
import {
  THEME_DENSITIES,
  THEME_LAYOUTS,
  THEME_PRESETS,
  THEME_RADII,
  THEME_SHADOWS,
  THEME_TYPOGRAPHIES,
  type ThemeColors,
  type ThemeSpec,
  type ThemeSurfaces,
} from "./tokens.ts";

export interface ThemeValidation {
  errors: string[];
  warnings: string[];
  /** 解析成功时的规范化 spec（errors 非空时调用方不得应用） */
  spec?: ThemeSpec;
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const COLOR_KEYS: readonly (keyof ThemeColors)[] = ["primary", "success", "warning", "error", "info"];
const SURFACE_KEYS: readonly (keyof ThemeSurfaces)[] = [
  "layoutBg",
  "containerBg",
  "siderBg",
  "headerBg",
  "border",
];
const SPEC_KEYS = new Set([
  "version",
  "preset",
  "colors",
  "surfaces",
  "radius",
  "density",
  "shadow",
  "typography",
  "layout",
  "brand",
  "chrome",
]);
const BRAND_KEYS = new Set(["name", "logo", "logoUrl"]);

/** logoUrl 的体积上限（theming.md §4 规则 5：内联 data URL ≤ 64KB） */
export const MAX_LOGO_BYTES = 64 * 1024;
/** logoUrl 只允许内联 SVG / PNG（自包含、随 spec 走、无文件服务面） */
const LOGO_URL_RE = /^data:image\/(?:svg\+xml|png);base64,([A-Za-z0-9+/=]+)$/;

/** 品牌位文本形态的长度上限（theming.md §4 规则 6：≤ 8 字符，超长降为 warning） */
export const MAX_LOGO_TEXT_CHARS = 8;

/** sRGB → 相对亮度（WCAG 2.x 公式） */
export function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

/** 对比度（1..21）：WCAG AA 要求正文 ≥ 4.5 */
export function contrastRatio(fore: string, back: string): number {
  const l1 = relativeLuminance(fore);
  const l2 = relativeLuminance(back);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

function isHex(value: unknown): value is string {
  return typeof value === "string" && HEX_RE.test(value);
}

function logoUrlBytes(url: string): number | undefined {
  const match = LOGO_URL_RE.exec(url);
  if (!match) return undefined;
  const base64 = match[1] ?? "";
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/**
 * 容错解析：unknown → ThemeSpec | undefined。
 *
 * 已知字段的类型不对（色值非 #RRGGBB、preset 不在白名单、radius 非档位…）→
 * **整体拒绝**（返回 undefined），调用方回默认主题。嵌套对象里的未知键被剥掉（前向兼容）。
 */
export function parseThemeSpec(raw: unknown): ThemeSpec | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (rec.version !== 1) return undefined;

  let preset: ThemeSpec["preset"];
  if (rec.preset !== undefined) {
    if (typeof rec.preset !== "string" || !THEME_PRESETS.includes(rec.preset as never)) return undefined;
    preset = rec.preset as ThemeSpec["preset"];
  }

  let colors: ThemeSpec["colors"];
  if (rec.colors !== undefined) {
    if (typeof rec.colors !== "object" || rec.colors === null) return undefined;
    const source = rec.colors as Record<string, unknown>;
    const picked: Partial<ThemeColors> = {};
    for (const key of COLOR_KEYS) {
      const value = source[key];
      if (value === undefined) continue;
      if (!isHex(value)) return undefined;
      picked[key] = value;
    }
    if (Object.keys(picked).length > 0) colors = picked;
  }

  let surfaces: ThemeSpec["surfaces"];
  if (rec.surfaces !== undefined) {
    if (typeof rec.surfaces !== "object" || rec.surfaces === null) return undefined;
    const source = rec.surfaces as Record<string, unknown>;
    const picked: Partial<ThemeSurfaces> = {};
    for (const key of SURFACE_KEYS) {
      const value = source[key];
      if (value === undefined) continue;
      if (!isHex(value)) return undefined;
      picked[key] = value;
    }
    if (Object.keys(picked).length > 0) surfaces = picked;
  }

  let radius: ThemeSpec["radius"];
  if (rec.radius !== undefined) {
    if (typeof rec.radius !== "number" || !(THEME_RADII as readonly number[]).includes(rec.radius)) return undefined;
    radius = rec.radius as ThemeSpec["radius"];
  }

  let density: ThemeSpec["density"];
  if (rec.density !== undefined) {
    if (typeof rec.density !== "string" || !(THEME_DENSITIES as readonly string[]).includes(rec.density)) return undefined;
    density = rec.density as ThemeSpec["density"];
  }

  let shadow: ThemeSpec["shadow"];
  if (rec.shadow !== undefined) {
    if (typeof rec.shadow !== "string" || !(THEME_SHADOWS as readonly string[]).includes(rec.shadow)) return undefined;
    shadow = rec.shadow as ThemeSpec["shadow"];
  }

  let typography: ThemeSpec["typography"];
  if (rec.typography !== undefined) {
    if (typeof rec.typography !== "string" || !(THEME_TYPOGRAPHIES as readonly string[]).includes(rec.typography)) {
      return undefined;
    }
    typography = rec.typography as ThemeSpec["typography"];
  }

  let layout: ThemeSpec["layout"];
  if (rec.layout !== undefined) {
    if (typeof rec.layout !== "string" || !(THEME_LAYOUTS as readonly string[]).includes(rec.layout)) return undefined;
    layout = rec.layout as ThemeSpec["layout"];
  }

  let brand: ThemeSpec["brand"];
  if (rec.brand !== undefined) {
    if (typeof rec.brand !== "object" || rec.brand === null) return undefined;
    const source = rec.brand as Record<string, unknown>;
    const picked: ThemeSpec["brand"] = {};
    if (source.name !== undefined) {
      if (typeof source.name !== "string") return undefined;
      if (source.name.trim()) picked.name = source.name.trim();
    }
    if (source.logo !== undefined) {
      if (typeof source.logo !== "string") return undefined;
      if (source.logo.trim()) picked.logo = source.logo.trim();
    }
    if (source.logoUrl !== undefined) {
      if (typeof source.logoUrl !== "string") return undefined;
      const bytes = logoUrlBytes(source.logoUrl);
      // 前缀/编码不合法、或体积超限 → 整体拒绝（坏字段整体拒绝，不半途降级）
      if (bytes === undefined || bytes > MAX_LOGO_BYTES) return undefined;
      picked.logoUrl = source.logoUrl;
    }
    if (Object.keys(picked).length > 0) brand = picked;
  }

  /** 项目皮肤（ShellHeader / ShellSider 消费）：只收静态字段，坏形状整体拒绝 */
  let chrome: ThemeSpec["chrome"];
  if (rec.chrome !== undefined) {
    if (typeof rec.chrome !== "object" || rec.chrome === null || Array.isArray(rec.chrome)) return undefined;
    const source = rec.chrome as Record<string, unknown>;
    const picked: NonNullable<ThemeSpec["chrome"]> = {};
    for (const key of ["envTag", "avatarText", "userName", "userRole", "siderFooter"] as const) {
      const value = source[key];
      if (value === undefined) continue;
      if (typeof value !== "string" || value.length > 120) return undefined;
      if (value.trim()) picked[key] = value.trim();
    }
    if (source.noticeCount !== undefined) {
      const value = source.noticeCount;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 9999) return undefined;
      picked.noticeCount = value;
    }
    for (const key of ["hideDebugTools", "collapseInHeader"] as const) {
      const value = source[key];
      if (value === undefined) continue;
      if (typeof value !== "boolean") return undefined;
      picked[key] = value;
    }
    if (Object.keys(picked).length > 0) chrome = picked;
  }

  return {
    version: 1,
    ...(preset ? { preset } : {}),
    ...(colors ? { colors } : {}),
    ...(surfaces ? { surfaces } : {}),
    ...(radius !== undefined ? { radius } : {}),
    ...(density ? { density } : {}),
    ...(shadow ? { shadow } : {}),
    ...(typography ? { typography } : {}),
    ...(layout ? { layout } : {}),
    ...(brand ? { brand } : {}),
    ...(chrome ? { chrome } : {}),
  };
}

/**
 * 详细校验（外观设置页与 CLI 门禁用）。
 *
 * `force: true` 时低对比度主色从 error 降为 warning（theming.md §4 规则 7）。
 */
export function validateTheme(raw: unknown, opts?: { force?: boolean }): ThemeValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const spec = parseThemeSpec(raw);

  if (!spec) {
    errors.push(
      "theme 解析失败：version 必须为 1；色值必须为 #RRGGBB；preset/radius/density/typography/layout 必须在白名单内；logoUrl 必须是 ≤64KB 的内联 SVG/PNG data URL",
    );
    return { errors, warnings };
  }

  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const key of Object.keys(raw as Record<string, unknown>)) {
      if (!SPEC_KEYS.has(key)) warnings.push(`未知字段已忽略：${key}`);
    }
    const brand = (raw as Record<string, unknown>).brand;
    if (brand && typeof brand === "object") {
      for (const key of Object.keys(brand as Record<string, unknown>)) {
        if (!BRAND_KEYS.has(key)) warnings.push(`brand 里的未知字段已忽略：${key}`);
      }
    }
  }

  if (spec.brand?.logo && Array.from(spec.brand.logo).length > MAX_LOGO_TEXT_CHARS) {
    warnings.push(`brand.logo 超过 ${MAX_LOGO_TEXT_CHARS} 字符，侧栏可能显示不全`);
  }
  if (spec.brand?.logoUrl && (logoUrlBytes(spec.brand.logoUrl) ?? 0) > MAX_LOGO_BYTES) {
    errors.push(`brand.logoUrl 超过 ${MAX_LOGO_BYTES} 字节上限`);
  }

  // 对比度门禁（WCAG AA）：主色上要放白字
  const primary = spec.colors?.primary;
  if (primary) {
    const ratio = contrastRatio(primary, "#ffffff");
    if (ratio < 4.5) {
      const message = `主色 ${primary} 与白色的对比度 ${ratio.toFixed(2)}:1 低于 WCAG AA 的 4.5:1（按钮白字可能看不清）`;
      if (opts?.force) warnings.push(`${message}（已 force 降级）`);
      else errors.push(message);
    }
  }

  return { errors, warnings, spec };
}
