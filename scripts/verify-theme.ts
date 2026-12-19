/**
 * 主题契约（theming.md §10 断言 1–4）：零浏览器、零网络。
 *
 *   node --no-warnings scripts/verify-theme.ts
 *
 * 覆盖：
 *  A. 默认等价：无 theme 配置时 token 与改造前的硬编码值逐项相等（P0 等值重构的锚点）
 *  B. 解析链：preset / spec 字段覆盖 / manifest 快捷方式 / 运行时注入 的优先级与字段级继承
 *  C. 双通道一致：antd token 与 CSS 变量同源（含 colorSplit 映射，避免误改组件边框）
 *  D. 校验器：坏 hex / 未知 preset / 非法 radius / 超限 logoUrl / 低对比度 全部拒收
 *  E. 品牌位：logo 文本/图片/inline 的取值链与 favicon
 *  F. diff：外观设置页「校验 → diff → 应用」的字段级差异
 */
import assert from "node:assert/strict";

import {
  DEFAULT_SURFACES,
  LAYOUT_DEFAULT_SURFACES,
  FIXED_TOKENS,
  PRESET_DEFAULTS,
  resolveThemeTokens,
  THEME_PRESETS,
  type ThemeSpec,
} from "../packages/core/src/theme/tokens.ts";
import {
  MAX_LOGO_BYTES,
  contrastRatio,
  parseThemeSpec,
  relativeLuminance,
  validateTheme,
} from "../packages/core/src/theme/spec.ts";
import { mergeManifestTheme } from "../packages/core/src/theme/store.ts";
import { buildAntdTheme, cssVariablesOf, svgBadgeUrl } from "../packages/core/src/theme/channels.ts";
import { themeDiff } from "../packages/core/src/theme/diff.ts";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name} -> ${error instanceof Error ? error.message : String(error)}`);
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

// ---------------------------------------------------------------- A. 默认等价（断言 2）

section("A. 默认基线：无主题配置 = P3 新视觉（语义色不变，排版/布局/表面为 editorial）");

check("默认 token：语义色/圆角/密度逐项不变，排版/布局/表面 = editorial", () => {
  const tokens = resolveThemeTokens({ version: 1 });
  assert.equal(tokens.preset, "default");
  assert.equal(tokens.colors.primary, "#1677ff");
  assert.equal(tokens.colors.success, "#52c41a");
  assert.equal(tokens.colors.warning, "#faad14");
  assert.equal(tokens.colors.error, "#ff4d4f");
  assert.equal(tokens.colors.info, "#1677ff");
  assert.deepEqual(tokens.surfaces, LAYOUT_DEFAULT_SURFACES.editorial);
  assert.deepEqual(tokens.surfaces, {
    layoutBg: "#f3f1ea",
    containerBg: "#fffdf8",
    siderBg: "#fffdf8",
    headerBg: "#fffdf8",
    border: "#e3dfd3",
  });
  assert.equal(tokens.radius, 6);
  assert.equal(tokens.density, "default");
  assert.equal(tokens.typography.preset, "editorial");
  assert.match(tokens.typography.displayFont, /Songti|Serif/i);
  assert.equal(tokens.typography.baseSize, 13);
  assert.equal(tokens.layout.preset, "editorial");
  assert.equal(tokens.layout.siderWidth, 224);
  assert.equal(tokens.layout.headerHeight, 56);
  assert.deepEqual(tokens.text, FIXED_TOKENS.text);
  assert.equal(tokens.codeBg, "#f6f8fa");
  assert.equal(tokens.codeBorder, "#eaeef2");
  assert.equal(tokens.loginBg, "linear-gradient(135deg, #f0f5ff 0%, #f9f0ff 100%)");
});

check("显式 typography/layout=default 可回退到旧视觉", () => {
  const tokens = resolveThemeTokens({ version: 1, typography: "default", layout: "antd-pro" });
  assert.equal(tokens.typography.preset, "default");
  assert.equal(tokens.typography.baseSize, 14);
  assert.equal(tokens.typography.displayFont, tokens.typography.uiFont);
  assert.equal(tokens.layout.preset, "antd-pro");
  assert.deepEqual(tokens.surfaces, DEFAULT_SURFACES);
});

check("老 manifest（只有 accentColor + logo，无 theme）：主色与 logo 等价现状", () => {
  const spec = mergeManifestTheme({ version: 1 }, { accentColor: "#13c2c2", logo: "🚚" });
  const tokens = resolveThemeTokens(spec);
  assert.equal(tokens.colors.primary, "#13c2c2", "accentColor 应映射到 colors.primary");
  assert.equal(tokens.brand.logo, "🚚");
  // 其余字段回默认（现状：ConfigProvider 只设 colorPrimary，其余走 antd 默认）
  assert.equal(tokens.surfaces.layoutBg, "#f3f1ea");
  assert.equal(tokens.radius, 6);
});

check("老的 🧩 占位 logo 视为未设置（不遮蔽内置标识）", () => {
  const spec = mergeManifestTheme({ version: 1 }, { logo: "🧩" });
  assert.equal(spec.brand?.logo, undefined);
});

check("三个内置应用的 accentColor 仍逐一生效（零迁移）", () => {
  const cases: Array<[string, string]> = [
    ["#1677ff", "default"],
    ["#13c2c2", "cyan"],
    ["#722ed1", "violet"],
  ];
  for (const [accent] of cases) {
    const tokens = resolveThemeTokens(mergeManifestTheme({ version: 1 }, { accentColor: accent }));
    assert.equal(tokens.colors.primary, accent);
  }
});

// ---------------------------------------------------------------- B. 解析链

section("B. 解析链：preset / 字段级覆盖 / manifest / 运行时");

check("preset 提供整套默认（cyan 的主色与 info 同步）", () => {
  const tokens = resolveThemeTokens({ version: 1, preset: "cyan" });
  assert.equal(tokens.colors.primary, "#13c2c2");
  assert.equal(tokens.colors.info, "#13c2c2");
  assert.equal(tokens.radius, PRESET_DEFAULTS.cyan.radius);
});

check("spec 显式字段覆盖 preset（只覆盖写了的字段）", () => {
  const tokens = resolveThemeTokens({
    version: 1,
    preset: "violet",
    colors: { primary: "#123456" },
    radius: 10,
  });
  assert.equal(tokens.colors.primary, "#123456", "显式主色优先");
  assert.equal(tokens.colors.error, PRESET_DEFAULTS.violet.colors.error, "未写字段继承 preset");
  assert.equal(tokens.radius, 10);
  assert.equal(tokens.surfaces.layoutBg, "#f3f1ea", "表面色继承 editorial 默认");
});

check("spec 表面色覆盖默认（只覆盖写了的键）", () => {
  const tokens = resolveThemeTokens({
    version: 1,
    surfaces: { siderBg: "#001529", border: "#e5e7eb" },
  });
  assert.equal(tokens.surfaces.siderBg, "#001529");
  assert.equal(tokens.surfaces.border, "#e5e7eb");
  assert.equal(tokens.surfaces.headerBg, "#fffdf8");
});

check("manifest accentColor 只填空缺（spec 显式主色优先）", () => {
  const spec = mergeManifestTheme(
    { version: 1, colors: { primary: "#aa0000" } },
    { accentColor: "#13c2c2", logo: "🚚" },
  );
  assert.equal(spec.colors?.primary, "#aa0000");
  assert.equal(spec.brand?.logo, "🚚", "logo 仍从 manifest 继承");
});

check("preset 非 default 时 manifest accentColor 不覆盖（切 preset 必须真的生效）", () => {
  // 内置应用 org 的 accentColor 恒为 #1677ff；主题只写 preset: cyan 时主色必须是青色，
  // 否则「切 preset 看起来没生效」——实测踩过的坑（浏览器层断言 B 抓到）
  const spec = mergeManifestTheme({ version: 1, preset: "cyan" }, { accentColor: "#1677ff" });
  assert.equal(resolveThemeTokens(spec).colors.primary, "#13c2c2");
});

check("显式 colors 时 manifest accentColor 同样不覆盖", () => {
  const spec = mergeManifestTheme(
    { version: 1, colors: { error: "#ff0000" } },
    { accentColor: "#1677ff" },
  );
  assert.equal(spec.colors?.primary, undefined, "只写了 error 时不注入 primary");
  assert.equal(resolveThemeTokens(spec).colors.primary, "#1677ff", "preset default 的主色即默认蓝");
});

check("manifest 没有 accentColor 时不注入（保持 preset / 默认）", () => {
  const spec = mergeManifestTheme({ version: 1, preset: "cyan" }, {});
  assert.equal(spec.colors?.primary, undefined);
  assert.equal(resolveThemeTokens(spec).colors.primary, "#13c2c2");
});

check("preset 白名单三档都有完整配色（无 undefined 洞）", () => {
  for (const preset of THEME_PRESETS) {
    const tokens = resolveThemeTokens({ version: 1, preset });
    for (const [key, value] of Object.entries(tokens.colors)) {
      assert.match(String(value), /^#[0-9a-fA-F]{6}$/, `${preset}.colors.${key}`);
    }
  }
});

// ---------------------------------------------------------------- C. 双通道一致（断言 3）

section("C. 双通道一致：antd token 与 CSS 变量同源");

check("antd token 与 tokens 逐项一致", () => {
  const tokens = resolveThemeTokens({
    version: 1,
    preset: "violet",
    colors: { success: "#00ff00" },
    radius: 2,
    surfaces: { border: "#dddddd" },
  });
  const theme = buildAntdTheme(tokens);
  const t = theme.token ?? {};
  assert.equal(t.colorPrimary, tokens.colors.primary);
  assert.equal(t.colorSuccess, "#00ff00");
  assert.equal(t.colorWarning, tokens.colors.warning);
  assert.equal(t.colorError, tokens.colors.error);
  assert.equal(t.colorInfo, tokens.colors.info);
  assert.equal(t.colorBgLayout, tokens.surfaces.layoutBg);
  assert.equal(t.colorBgContainer, tokens.surfaces.containerBg);
  assert.equal(t.borderRadius, 2);
  // 分隔线必须映射到 colorSplit 对应的 colorBorderSecondary，
  // **不能**是 colorBorder（antd 默认 #d9d9d9，改了会连组件边框一起变色）
  assert.equal(t.colorBorderSecondary, "#dddddd");
  assert.equal(t.colorBorder, undefined, "不得写入 colorBorder");
});

check("Layout 组件色（侧栏/顶栏/内容区）随 token 变化", () => {
  const tokens = resolveThemeTokens({ version: 1, surfaces: { siderBg: "#001529", headerBg: "#111111" } });
  const layout = buildAntdTheme(tokens).components?.Layout ?? {};
  assert.equal(layout.siderBg, "#001529");
  assert.equal(layout.headerBg, "#111111");
  assert.equal(layout.bodyBg, tokens.surfaces.layoutBg);
});

check("CSS 变量覆盖全部约定名，且与 tokens 同值", () => {
  const tokens = resolveThemeTokens({ version: 1, preset: "cyan", radius: 10 });
  const vars = cssVariablesOf(tokens);
  assert.equal(vars["--modu-primary"], "#13c2c2");
  assert.equal(vars["--modu-success"], "#52c41a");
  assert.equal(vars["--modu-warning"], "#faad14");
  assert.equal(vars["--modu-error"], "#ff4d4f");
  assert.equal(vars["--modu-info"], "#13c2c2");
  assert.equal(vars["--modu-bg-layout"], "#f3f1ea");
  assert.equal(vars["--modu-bg-container"], "#fffdf8");
  assert.equal(vars["--modu-bg-sider"], "#fffdf8");
  assert.equal(vars["--modu-bg-header"], "#fffdf8");
  assert.equal(vars["--modu-border"], "#e3dfd3");
  assert.equal(vars["--modu-text"], FIXED_TOKENS.text.primary);
  assert.equal(vars["--modu-text-secondary"], FIXED_TOKENS.text.secondary);
  assert.equal(vars["--modu-text-tertiary"], FIXED_TOKENS.text.tertiary);
  assert.equal(vars["--modu-radius"], "10px");
  assert.equal(vars["--modu-code-bg"], "#f6f8fa");
  assert.equal(vars["--modu-code-border"], "#eaeef2");
  assert.equal(vars["--modu-login-bg"], FIXED_TOKENS.loginBg);
  assert.equal(vars["--modu-font-display"], tokens.typography.displayFont);
  assert.equal(vars["--modu-font-ui"], tokens.typography.uiFont);
  assert.equal(vars["--modu-font-mono"], tokens.typography.monoFont);
  assert.equal(vars["--modu-base-size"], "13px");
  assert.equal(vars["--modu-sider-width"], "224px");
  assert.equal(vars["--modu-header-height"], "56px");
  assert.equal(vars["--modu-content-padding"], "24px");
  assert.equal(vars["--modu-shadow"], "none");
  assert.equal(vars["--modu-font-size-sm"], "11px");
  assert.equal(vars["--modu-font-size-lg"], "17px");
  // 反向：不允许多余变量名（防止两通道漂移）
  assert.equal(Object.keys(vars).length, 27);
});

// ---------------------------------------------------------------- D. 校验器（断言 4）

section("D. 校验器：非法 spec 拒收，合法放行");

check("合法 spec：0 error（preset + 全套字段）", () => {
  const verdict = validateTheme({
    version: 1,
    preset: "cyan",
    colors: { primary: "#0958d9" },
    surfaces: { siderBg: "#ffffff" },
    radius: 6,
    density: "compact",
    brand: { name: "测试系统", logo: "🧪" },
  });
  assert.deepEqual(verdict.errors, []);
});

check("坏 hex 拒收", () => {
  for (const bad of ["#12", "red", "#12345g", "1677ff"]) {
    const verdict = validateTheme({ version: 1, colors: { primary: bad } });
    assert.ok(verdict.errors.length > 0, `应拒收 ${bad}`);
    assert.equal(parseThemeSpec({ version: 1, colors: { primary: bad } }), undefined);
  }
});

check("未知 preset 拒收", () => {
  assert.equal(parseThemeSpec({ version: 1, preset: "neon" }), undefined);
  assert.ok(validateTheme({ version: 1, preset: "neon" }).errors.length > 0);
});

check("非法 radius / density 拒收", () => {
  assert.equal(parseThemeSpec({ version: 1, radius: 4 }), undefined);
  assert.equal(parseThemeSpec({ version: 1, density: "cozy" }), undefined);
});

check("version 非 1 拒收（形状不合法）", () => {
  assert.equal(parseThemeSpec({ version: 2 }), undefined);
  assert.equal(parseThemeSpec(null), undefined);
  assert.equal(parseThemeSpec("[]"), undefined);
});

check("logoUrl：非 data URL 拒收；超 64KB 拒收", () => {
  assert.equal(parseThemeSpec({ version: 1, brand: { logoUrl: "https://x/logo.png" } }), undefined);
  const big = `data:image/png;base64,${"A".repeat(Math.ceil((MAX_LOGO_BYTES + 1024) * 1.4))}`;
  assert.equal(parseThemeSpec({ version: 1, brand: { logoUrl: big } }), undefined);
  const ok = `data:image/png;base64,${"A".repeat(64)}`;
  assert.ok(parseThemeSpec({ version: 1, brand: { logoUrl: ok } }));
});

check("低对比度主色：默认 error，force 降级为 warning", () => {
  const raw = { version: 1, colors: { primary: "#f0f0f0" } };
  const strict = validateTheme(raw);
  assert.ok(strict.errors.some((line) => line.includes("对比度")), "应报对比度错误");
  const forced = validateTheme(raw, { force: true });
  assert.deepEqual(forced.errors, []);
  assert.ok(forced.warnings.some((line) => line.includes("对比度")));
});

check("antd 默认蓝 #1677ff 与白色的对比度 = 4.11（低于 AA 4.5，故只对显式主色告警）", () => {
  const ratio = contrastRatio("#1677ff", "#ffffff");
  assert.ok(Math.abs(ratio - 4.11) < 0.02, `实际 ${ratio.toFixed(3)}`);
  assert.ok(Math.abs(relativeLuminance("#000000") - 0) < 1e-9);
  assert.ok(Math.abs(relativeLuminance("#ffffff") - 1) < 1e-9);
  assert.ok(Math.abs(contrastRatio("#000000", "#ffffff") - 21) < 1e-9);
});

check("未知字段：warning 而非 error（前向兼容）", () => {
  const verdict = validateTheme({ version: 1, futureToken: "#000000", brand: { slogan: "x" } });
  assert.deepEqual(verdict.errors, []);
  assert.ok(verdict.warnings.some((line) => line.includes("futureToken")));
  assert.ok(verdict.warnings.some((line) => line.includes("slogan")));
});

check("logo 文本超 8 字符：warning", () => {
  const verdict = validateTheme({ version: 1, brand: { logo: "123456789" } });
  assert.deepEqual(verdict.errors, []);
  assert.ok(verdict.warnings.some((line) => line.includes("8 字符")));
});

// ---------------------------------------------------------------- E. 品牌位（断言 5 的 Node 侧）

section("E. 品牌位：logo 取值链");

check("logoUrl 优先于 logo 文本", () => {
  const tokens = resolveThemeTokens({
    version: 1,
    brand: { logo: "🧩", logoUrl: "data:image/png;base64,AAAA" },
  });
  assert.equal(tokens.brand.logoUrl, "data:image/png;base64,AAAA");
  assert.equal(tokens.brand.logo, "🧩");
});

check("品牌名：显式设置时覆盖项目名兜底", () => {
  const tokens = resolveThemeTokens({ version: 1, brand: { name: "集团中台" } });
  assert.equal(tokens.brand.name, "集团中台");
  // 未设置时 brand.name 为空，由外壳走 currentBrand()（项目名/产品名）
  assert.equal(resolveThemeTokens({ version: 1 }).brand.name, undefined);
});

check("svgBadgeUrl：生成可用的内联 SVG data URL（主色可变）", () => {
  const url = svgBadgeUrl("M", "#722ed1");
  assert.ok(url.startsWith("data:image/svg+xml,"));
  const decoded = decodeURIComponent(url.slice("data:image/svg+xml,".length));
  assert.ok(decoded.includes('fill="#722ed1"'));
  assert.ok(decoded.includes(">M</text>"));
});

// ---------------------------------------------------------------- F. diff

section("F. diff：字段级差异（应用前可审阅）");

check("diff 列出新增 / 修改的字段", () => {
  const before: ThemeSpec = { version: 1, preset: "default" };
  const after: ThemeSpec = { version: 1, preset: "cyan", colors: { primary: "#13c2c2" }, radius: 10 };
  const entries = themeDiff(before, after);
  const paths = entries.map((entry) => entry.path).sort();
  assert.deepEqual(paths, ["colors.primary", "preset", "radius"]);
  const presetEntry = entries.find((entry) => entry.path === "preset")!;
  assert.equal(presetEntry.from, "default");
  assert.equal(presetEntry.to, "cyan");
});

check("diff 对相同 spec 返回空（避免无意义应用）", () => {
  const spec: ThemeSpec = { version: 1, preset: "violet", brand: { name: "A" } };
  assert.deepEqual(themeDiff(spec, { ...spec }), []);
});

// ---------------------------------------------------------------- 汇总

console.log(`\n${"─".repeat(60)}`);
if (failed === 0) {
  console.log(`✓ 主题契约：${passed} 项全部通过`);
} else {
  console.log(`✗ 主题契约：${passed} 通过 / ${failed} 失败`);
  for (const name of failures) console.log(`   - ${name}`);
  process.exitCode = 1;
}
