# 样式管理：主题、品牌与 Logo

> 状态: 🟡 现行（2026-10-31 立项 → **同日 P0 + P1 已落地**；2026-11-04 P3 落地 `typography`/`layout` 与 editorial 默认；P2（暗色/项目资产 logo/多租户）仍为 📋 规划）
> 关联: [AGENTS.md](../../AGENTS.md)（铁律 1 · 铁律 4 · 铁律 8 · 2.3 端划分）· [ui-borrowing.md](ui-borrowing.md) · [embedding.md](embedding.md) · [studio-scope.md](studio-scope.md)

## 0. 目标 / 现状 / 差距 / 验收标准

**目标**：让「界面风格、平台 logo、系统配色」成为**可配置、可校验、可回滚的 modu 配置**，而不是散落在源码里的硬编码。三个子目标：

1. **更换界面风格**——不重新构建即可切换风格（主色 / 圆角 / 密度等 token 级风格）；
2. **预留平台 logo**——平台级（部署 / OEM）与项目级（随项目走）两级 logo，全链路消费（侧栏 / 登录页 / favicon / 标题）；
3. **整体系统配色**——语义色 + 中性色阶的 token 体系，带内置 preset 与对比度门禁，暗色预留。

**现状**（截至 2026-10-31）：主题能力只有一个主色 token 起作用，其余颜色全部硬编码；logo 只有侧栏一个消费位且只支持 emoji/文本；无 favicon；登录页品牌写死 "Oct Modu"。

**差距**：换风格无入口、logo 链路缺失、配色无体系、外观配置无 spec / 无校验 / 无存储约定（详见 §1 现状盘点）。

**验收标准**：见 §10（门禁与断言）——断言先写、再改实现（AGENTS.md §七口径）。
**落地情况（2026-11-04）**：§10 的断言 1–7 全部由脚本覆盖并全绿；
实现落位见 §9，门禁 `verify:theme` / `verify:shell`（断言条数以脚本输出为准）。
P3 增补：`typography`（default/editorial）+ `layout`（antd-pro/editorial）白名单 token；
默认 editorial（纸底 + 衬线标题 + 13px 正文）；显式写 `default` / `antd-pro` 可回旧视觉。

---

## 1. 现状盘点（截至 2026-10-31）

### 1.1 已有的机制（可复用，不另造）

| 机制 | 位置 | 说明 |
|---|---|---|
| antd 主题入口 | `packages/core/src/app/App.tsx` ConfigProvider | 仅 `colorPrimary` + `borderRadius` 两个 token；主色 `app.accentColor ?? "#1677ff"` |
| 品牌名解析 | `packages/core/src/app/shell/brand.ts` | 三级：运行时 `__MODU_BRAND__` → 构建期 `VITE_BRAND` → 项目名 / `Modu`。**logo 无同构机制** |
| manifest 外观字段 | `packages/core/src/apps/types.ts` | `logo`（emoji / 短文本）+ `accentColor`；三个内置应用各一种主色；`parseManifest` 给安全默认 |
| 配置存储链 | `packages/core/src/config/**` | `IndexedDB → localStorage → 内存` 降级 + `oct-modu:<appId>:<name>:v1` 键约定 + bootstrap 水合 |
| 项目文件先例 | `.modu/system.json` 等 | 项目模式配置随项目目录走、发布内联进 workbench 产物 |

### 1.2 硬编码清单（P0 要清零的靶子）

| 位置 | 内容 |
|---|---|
| `packages/core/src/app/AppLayout.tsx` | 内容区 / 嵌入区背景 `#f5f7fa`（两处） |
| `packages/core/src/app/shell/ShellSider.tsx` | 边框 `#f0f0f0`（三处）、图标色 fallback `#1677ff`、折叠钮 `rgba(0,0,0,0.45)` |
| `packages/core/src/app/shell/ShellHeader.tsx` | 顶栏背景 `#fff`、边框 `#f0f0f0` |
| `packages/core/src/pages/iam/Login.tsx` | 渐变背景 `#f0f5ff → #f9f0ff`、标题写死 "Oct Modu"（不走品牌位机制） |
| `packages/core/src/styles.css` | `pre` 背景 `#f6f8fa` / 边框 `#eaeef2` |
| `packages/core/src/spec/renderer.tsx` | 画布选中描边 `#1677ff`（编辑器） |
| 两端 `index.html` | **无任何 favicon 声明**；`document.title` 后缀 `· Oct Modu` 写死在 App.tsx |

### 1.3 差距结论

换风格、换 logo、调配色今天都**只能改代码重新构建**；且颜色值散落 6 个文件，没有单一事实源，无暗色路径，无对比度约束。

---

## 2. 定位：哪一层、哪一端

- **层**：L1 平台骨架（外观是平台配置的一部分，不是业务能力）。
- **端**：配置入口在 **studio**（「外观设置」页，硬规则 1：配置归 studio）；运行态消费在 **core shell**（`packages/core/src/app/**`，两端共享外壳，天然双端生效）；workbench 业务用户**只消费不配置**。
- **新增页面归属端声明**：`modu-studio/src/pages/appearance/` → **studio**。
- **铁律对照**：
  - 铁律 1：主题是 modu 配置 → 只存自有存储（本地库 / 项目目录 / 运行时注入），**绝不写数据源**；
  - 铁律 4：外观是 spec（ThemeSpec v1）→ 可序列化、可 diff、走「校验 → diff → 应用」；
  - 铁律 8：嵌入时宿主可注入品牌，走既有受控 env 通道，业务页不感知（同「页面不知道自己在哪」）。

---

## 3. 核心设计决策

**D1 · 单一事实源 = 设计 token，双通道下发。**
`packages/core/src/theme/tokens.ts` 定义 `ThemeTokens`，同时下发两条通道：① antd `ConfigProvider theme`（组件树内所有 antd 组件）；② CSS 变量 `--modu-*`（挂在 `:root`，供 inline style、`styles.css`、物料消费）。两条通道由同一个 resolver 产出，**不允许出现第三处色值来源**。

**D2 · 物料只见 CSS 变量，不感知主题系统。**
这是「页面不知道自己在哪」的同构推广：物料 / PageSpec 渲染器**不得 import theme 模块**，只能消费 `var(--modu-*)`。好处：主题系统整体可摘除（回滚），物料不用跟着改。

**D3 · 外观是 spec（ThemeSpec v1），禁止任意 CSS 注入。**
风格更换 = 换 token 值，不是注入样式字符串。任意 CSS / LESS 不可校验语义、不可 diff、是 XSS 面，⛔ 明确不做（见 §12）。这保证铁律 4 的「可校验配置」成立。

**D4 · 独立 theme spec；manifest 的 `logo` / `accentColor` 保留为兼容快捷方式。**
项目模式落 `.modu/theme.json`（第六份 spec，与 system.json 先例同构：manifest 管身份与能力，theme 管外观，各自独立演进 / diff / 回滚）。合并优先级见 §7。三个内置 manifest 的 `accentColor` **不用迁移**。

**D5 · logo 两级预留，消费位全链路。**
平台级（部署 / OEM：运行时 env → 构建期 env → 内置默认 SVG）与项目级（theme spec / manifest）。消费位：侧栏 logo 区（现状）、登录页（替换写死的 "Oct Modu"）、favicon（动态注入 `<link rel="icon">`，补齐两端 index.html 缺失）、`document.title` 品牌后缀。logo 只接受 **emoji / 短文本 / 内联 data URL（SVG / PNG，≤ 64KB）**——自包含、随 spec 走、可 diff、无文件服务面。

**D6 · 配色 = 语义色 + 中性色阶 + preset + 对比度门禁；暗色留给 v2。**
语义五色（primary / success / warning / error / info）+ 表面五色（layout / container / sider / header / border）+ 文本三级。内置 preset 与现有三个内置应用主色对齐（零迁移）。校验器内置 WCAG AA 对比度检查（主色上白字 ≥ 4.5:1）。`mode: dark` **不进 v1**——避免「字段存在但不生效」（纲领纪律：不把目标当已生效）；暗色在 ThemeSpec v2 引入（antd `darkAlgorithm` + CSS 变量双套）。

**D7 · 风格更换只做 token 级，布局/字体用「命名单档」表达。**
色、圆角（2/6/10 三档）、密度（紧凑 / 默认，antd `componentSize` 传导）。
2026-11-04 增补（P3）：允许 `typography`（`default` / `editorial`）与 `layout`（`antd-pro` / `editorial`）
两个**白名单命名单档**——它们只切换 token（字体栈、尺寸、表面），不接受自由 CSS，也不做「侧栏 ↔ 顶栏」的任意形态切换。
自由布局仍是 shell 结构改动，⛔ 不在本方案范围（另立项）。

---

## 4. ThemeSpec v1 契约

```jsonc
// .modu/theme.json（项目模式）或 oct-modu:<appId>:theme:v1（非项目模式）
{
  "version": 1,
  "preset": "default",            // preset 名，白名单校验；给整套默认值
  "typography": "editorial",      // 可选：default | editorial（命名字体档，白名单）
  "layout": "antd-pro",           // 可选：antd-pro | editorial（命名布局档，白名单）
  "colors": {                     // 语义五色；缺省从 preset 继承
    "primary": "#1677ff",
    "success": "#52c41a",
    "warning": "#faad14",
    "error": "#ff4d4f",
    "info": "#1677ff"
  },
  "surfaces": {                   // 表面五色；缺省从 preset 继承
    "layoutBg": "#f5f7fa",
    "containerBg": "#ffffff",
    "siderBg": "#ffffff",
    "headerBg": "#ffffff",
    "border": "#f0f0f0"
  },
  "radius": 6,                    // 2 | 6 | 10
  "density": "default",           // "compact" | "default"
  "brand": {                      // 品牌位；与 brand.ts 的名字机制合并
    "name": "我的业务系统",        // 缺省走既有三级解析（项目名/__MODU_BRAND__）
    "logo": "🧩",                 // emoji / 短文本（≤ 8 字符）
    "logoUrl": "data:image/svg+xml;base64,…" // 或内联图片；≤ 64KB
  },
  "chrome": {                     // 可选：项目皮肤（顶栏 / 侧栏的命名档，不做任意 CSS）
    "envTag": "原型演示",          // 顶栏右上环境标签；不写则不显示
    "noticeCount": 33,            // 通知铃铛角标数字（整数 0–9999，0 不显示角标）
    "avatarText": "张",           // 头像内文字（1–2 字）
    "userName": "张三",           // 头像右侧用户名
    "userRole": "系统管理员 · 化验室", // 用户名下的角色副标题
    "siderFooter": "化验管理原型 · 2026-11-11", // 侧栏底部说明文字（可含 \n 换行）
    "hideDebugTools": true,       // 隐藏平台调试工具（请求日志 / 数据源状态 / 应用切换）
    "collapseInHeader": true      // 侧栏折叠按钮收进顶栏
  }
}
```

> **chrome 的键名以 `ThemeChrome`（`packages/core/src/theme/tokens.ts`）为准**：上面八个就是全集。
> 字符串键 ≤ 120 字符、`noticeCount` 为 0–9999 的整数、两个布尔键只收 boolean，
> 任一键形状不对 → **整个 chrome 块被拒**（`parseThemeSpec` 返回 undefined，回默认皮肤）；
> 写了表外的键（例如早期草稿里的 `header` / `headerEnvLabel`）则被**静默丢弃**——不报错也不生效，
> 所以照旧文档抄键名会表现为「配了没反应」。真实消费方见 `examples/lab-compliance/.modu/theme.json`。

**校验规则**（`validateTheme`，落在 `packages/core/src/theme/spec.ts`，Node 侧可 import，供 `modu validate --project=` 复用）：

| # | 规则 | 级别 |
|---|---|---|
| 1 | `version` 必须为 1 | error |
| 2 | `preset` 必须在白名单（`default` / `cyan` / `violet`） | error |
| 3 | 色值必须是 `#RRGGBB` hex | error |
| 4 | `radius` ∈ {2, 6, 10}；`density` ∈ {compact, default} | error |
| 5 | `logoUrl` 只允许 `data:image/svg+xml` / `data:image/png` 前缀，解码后 ≤ 64KB | error |
| 6 | `brand.logo`（文本形态）≤ 8 字符 | warning |
| 7 | primary 与白色的对比度 ≥ 4.5:1（WCAG AA，relative luminance 计算） | error（可 `--force-theme` / `force: true` 降为 warning） |
| 8 | 未知字段 | warning（前向兼容提示） |

容错原则与 `parseManifest` 一致：缺字段给安全默认（preset 继承），坏字段整体拒绝并回默认——**不能因为一个脏主题白屏**。

> **v1.1 增补（2026-11-04，P3）**：`typography` / `layout` 缺省为 `editorial`（平台新视觉）；显式写 `default` / `antd-pro` 可回到旧视觉。
> 两者是**白名单字符串**，不是自由对象：
> 未知值整体拒绝（与 preset 同一条容错规则）。`editorial` 字体档的 display 字体栈固定为
> `"Songti SC","Noto Serif SC","Source Han Serif SC",Georgia,serif`（只影响标题/品牌位，正文仍是 UI 字体）；
> `antd-pro` 与 `editorial` 布局档的尺寸都是固定 token（224/56/24），不做任意像素配置。
> 回滚：删这两个字段即回 `default` / `antd-pro`，无数据迁移。

> **实测修正（2026-10-31）**：`brand.logoUrl` 的体积上限已并入 `parseThemeSpec`（不只是 `validateTheme`）——
> 坏形状整体拒绝，避免「解析通过、校验才报错」的半途状态。另外 antd 默认蓝 `#1677ff` 与白色的
> 实测对比度是 **4.11:1**（低于 AA 的 4.5），因此该门禁只对**显式设置**的主色生效；
> `--force-theme` 是给「客户坚持用品牌色」留的显式降级口（降为 warning，不静默放过）。

---

## 5. Logo 体系

### 5.1 来源矩阵（优先级自上而下）

| 级别 | 来源 | 生效范围 | 场景 |
|---|---|---|---|
| 1 | 运行时注入 `window.__MODU_ENV__.__MODU_THEME__`（JSON） | 整个部署（双端） | 嵌入宿主 / 实施方现场换肤，**不重新构建**（与 `__MODU_BRAND__` 同通道、同动机） |
| 2a | 项目模式 `.modu/theme.json` | 该项目 | 项目统一品牌，随项目目录走，发布内联进 workbench 产物 |
| 2b | 非项目模式存储键 `oct-modu:<appId>:theme:v1` | 该应用（`?app=` 同源多应用） | studio 里每个应用各自配 |
| 3 | manifest 兼容快捷方式 `logo` / `accentColor` | 该项目 / 应用 | 极简项目不写 theme.json 也有最小外观（现状行为，零迁移） |
| 4 | 内置默认（preset `default` + 内置 modu SVG 标识） | — | 兜底 |

构建期只保留 `VITE_BRAND`（已有）+ `VITE_LOGO`（新增，OEM 静态部署）；**完整主题不走构建期**——换主题不应要求重新构建，这正是 brand.ts 已经验证过的设计动机。

### 5.2 消费位矩阵

| 消费位 | 现状 | 方案 |
|---|---|---|
| 侧栏 logo 区 | `app.logo`（emoji/文本）或 AppstoreOutlined | logoUrl 优先 → logo → 平台级 → 内置 SVG；折叠态只显示 logo（现状已如此） |
| 登录页 | 标题写死 "Oct Modu" | 走品牌位机制（logo + 品牌名），渐变背景 token 化 |
| favicon | **缺失** | 运行时动态注入 `<link rel="icon">`（logoUrl 的 data URL，或内置 SVG）；index.html 放默认占位 |
| `document.title` | `${app.title} · Oct Modu` | 后缀改用 `resolveBrand()`，不再写死 |
| studio 应用切换下拉 | `item.logo ?? "▦"` | 同侧栏取值链 |

---

## 6. 配色体系

### 6.1 Token 清单（`ThemeTokens`）

| 组 | token | antd 映射 | CSS 变量 |
|---|---|---|---|
| 语义色 | primary / success / warning / error / info | `colorPrimary` 等 | `--modu-primary` 等 |
| 表面色 | layoutBg / containerBg / siderBg / headerBg / border | `colorBgLayout` 等 | `--modu-bg-layout` 等 |
| 文本色 | text / textSecondary / textTertiary | `colorText` 等 | `--modu-text` 等 |
| 形状 | radius | `borderRadius` | `--modu-radius` |
| 密度 | density | `componentSize`（small/middle） | — |
| 排版 | typography（default/editorial） | `fontFamily` / `fontSize` | `--modu-font-ui` / `--modu-font-display` / `--modu-font-mono` / `--modu-base-size` |
| 布局 | layout（antd-pro/editorial） | `Layout.headerHeight` | `--modu-sider-width` / `--modu-header-height` / `--modu-content-padding` |

文本色默认直接用 antd 派生（不进 spec——**spec 只收品牌决策，不收派生值**，否则 diff 噪声大且易配出坏对比度）。

### 6.2 内置 preset

| preset | 主色 | 对应 |
|---|---|---|
| `default` | `#1677ff` | antd v5 默认蓝（= 现状默认，零迁移） |
| `cyan` | `#13c2c2` | 内置演示应用之一的主色 |
| `violet` | `#722ed1` | 内置演示应用之一的主色 |

preset 只是一组默认值的命名捆绑；spec 里显式写的字段覆盖 preset。新增 preset = 改 `tokens.ts` 一处常量表（不涉及校验器 / 外壳改动）。

### 6.3 暗色模式（v2，预留不实现）

ThemeSpec v2 引入 `mode: "light" | "dark"`：antd `theme.darkAlgorithm` + CSS 变量出双套。v2 需同步解决 Chart 等物料的色板联动（物料仍只读 `--modu-*`，变量换值即联动——这正是 D2 的回报）。

---

## 7. 取值优先级与合并规则

```
运行时 __MODU_THEME__（整体对象，宿主/实施方显式换肤时以此为准）
  ↓ 未注入
项目 theme.json（项目模式）或 存储键（非项目模式）
  ↓ 无 spec / spec 缺字段
manifest 快捷方式（logo / accentColor，仅映射到 brand.logo 与 colors.primary）
  ↓ 都没有
内置默认（preset default）
```

合并规则（实现见 `theme/store.ts` 的 `mergeManifestTheme` + `tokens.ts` 的 `resolveThemeTokens`）：
**对象级整体覆盖、字段级向下继承**——上级出现即整体生效，未出现的字段取下级；`brand.name` 缺省时继续走 brand.ts 既有三级解析（不破坏「项目模式显示项目名」的行为，ShellSider 注释里的用户原话仍然成立）。

**向后兼容验收**：老 manifest（只有 `logo` + `accentColor`、无 theme.json）解析结果与现状**逐 token 等价**。

> **实测坑（2026-10-31，浏览器层断言抓到的）**：manifest 的 `accentColor` 是**快捷方式**，
> 只能在「主题本身没有配色意图」时生效。「有配色意图」= 显式写了 `colors` 任一键，或选了非 `default` 的 preset。
> 否则会出这个 bug：主题只写 `preset: "cyan"`，而内置应用 org 的 `accentColor` 仍是 `#1677ff`，
> 主色被快捷方式拉回默认蓝 —— 表现成「切 preset 没生效」。`verify:theme` 已把这条钉成反向断言。

---

## 8. 存储与通道

| 通道 | 约定 |
|---|---|
| 存储键 | `oct-modu:<appId>:theme:v1`（非项目模式；落地时登记进 AGENTS.md §九） |
| 项目文件 | `.modu/theme.json`（落地时登记进 studio-scope.md 的 `.modu/` 清单与发布内联范围） |
| 运行时注入 | `window.__MODU_ENV__.__MODU_THEME__`（JSON 字符串；env.js / 嵌入宿主；复用既有通道，**不新增 postMessage 协议**） |
| hub | 项目模式经既有 `GET /__modu/config` 只读透传，无新端点、无写端点 |
| MCP | **不加 theme 写工具**——外观走 studio 人工操作（与 `iam.json` / `ai.json` 同为只读先例）；`modu validate --project=` 增加对 theme.json 的静态校验（读入参，不改变任何写目标） |
| 嵌入模式 | `?embed=1` 同样应用主题（裸内容区背景 token 化）；宿主要覆盖就经 env 注入（D5 来源矩阵第 1 级） |

---

## 9. 落位（遵守架构边界，`check:boundaries` 守护）

| 能力 | 落位 | 说明 |
|---|---|---|
| token 定义与解析 | `packages/core/src/theme/tokens.ts` | core 层通用能力；PRESET_DEFAULTS + `resolveThemeTokens()` + 固定常量 |
| 双通道映射 | `packages/core/src/theme/channels.ts` | `buildAntdTheme` + `cssVariablesOf` + favicon 生成（**纯函数，Node 可测**） |
| 浏览器副作用 | `packages/core/src/theme/apply.tsx` | `applyTokensToDocument`（:root CSS 变量 + favicon）+ `useThemeEffects`（标题） |
| 品牌名/标识 | `packages/core/src/theme/brand.ts` + `theme/Logo.tsx` | 品牌名解析下沉（pages 不得依赖 shell，R3）；logo 取值链组件 |
| spec 契约与校验 | `packages/core/src/theme/spec.ts` | `validateTheme`（Node 可 import，与 `system/spec.ts` 同构） |
| store | `packages/core/src/theme/store.ts` | `useSyncExternalStore` + ConfigSource 落库（与既有 store 同构） |
| 消费 | `app/App.tsx`（ConfigProvider + CSS 变量注入）、`app/AppLayout.tsx`、`app/shell/Shell{Sider,Header}.tsx`、`pages/iam/Login.tsx`、`styles.css` | 全部改读 token / CSS 变量，清零 §1.2 清单 |
| 配置页 | `modu-studio/src/pages/appearance/`（`index.tsx` 编排 + `ThemeForm.tsx` + `ThemePreview.tsx` + `actions.tsx` + `diff.ts`） | 遵守 6.1 一页一目录；**归属端：studio**；「校验 → diff → 应用」三段式，实时预览停在提案 |
| 物料 | **零改动** | 物料不 import theme；需要主题色的物料（如 Chart 色板）读 CSS 变量 |

## 10. 门禁与断言（先写断言，再改实现）

| # | 断言 | 落点 | 期 |
|---|---|---|---|
| 1 | `app/**` 与 `Login.tsx`、`styles.css`、`spec/renderer.tsx` 无十六进制色值字面量（白名单：`theme/` 目录；antd Tag 的语义色名如 `color="geekblue"` 不算） | `verify:shell` E 节 | ✅ P0 |
| 2 | 老 manifest（无 theme）解析结果与 **P3 基线**逐 token 一致（语义色/圆角/密度不变；排版/布局/表面为 editorial） | `verify:theme` A 节 | ✅ P0/P3 |
| 3 | token 变化 → antd token 与 CSS 变量同步变化（双通道一致；含「不得写 colorBorder」的反向断言） | `verify:theme` C 节 | ✅ P0 |
| 4 | `validateTheme` 拒收：坏 hex / 未知 preset / 超 64KB logo / 低对比度主色（`force` 降级） | `verify:theme` D 节 + `modu:validate` | ✅ P1 |
| 5 | `modu check --project` 对 `.modu/theme.json` 走同一校验器 | `modu:validate --project=`（`--force-theme` 降级） | ✅ P1 |
| 6 | 外观页改 preset → `--modu-primary` 生效、favicon 替换、刷新后保持、零非 GET、无控制台错误 | `verify:theme:browser`（14 项） | ✅ P1 |
| 7 | 发布产物内联项目 theme；非法 theme 拒绝发布 | `verify:release`（22 项） | ✅ P1 |

## 11. 分期实施

**P0 · token 化与 logo 链路（纯重构 + 补缺，行为不变）** ✅ 已完成（2026-10-31）
- `theme/` 模块（tokens / resolver；store 可后置）；App.tsx ConfigProvider 扩全 token + CSS 变量注入；
- 清零 §1.2 硬编码（改读 `var(--modu-*)`）；登录页走品牌位机制；
- favicon 补齐 + `document.title` 后缀走 `resolveBrand()`；内置默认 modu SVG 标识；
- 验收：断言 1–3 全绿；**视觉与现状逐像素等价**（默认值即现状值）。

**P1 · ThemeSpec 与外观设置页** ✅ 已完成（2026-10-31）
- `theme/spec.ts` + `theme/store.ts`；manifest 兼容合并；项目模式 `.modu/theme.json`；
- studio `#/appearance` 页：表单（preset / 色 / 圆角 / 密度 / 品牌位）+ 实时预览 + 校验 → diff → 应用；
- 验收：断言 4–7 全绿。

> **表面色与布局档绑定（P3）**：`layout: "editorial"` 的缺省表面色是纸底
> （`#f3f1ea / #fffdf8 / #fffdf8 / #fffdf8 / #e3dfd3`），`layout: "antd-pro"` 仍是中性灰
> （`#f5f7fa / #ffffff / … / #f0f0f0`）。项目可在 `theme.json.surfaces` 逐键覆盖。
> 颜色/表面仍由项目掌握；preset 只决定语义色，不改变布局档的表面默认。

**P2 · 扩展（按需另立项）**
- 暗色模式（ThemeSpec v2，见 §6.3）；项目相对路径 logo 资产（需 hub 白名单，参照 jsondir 纪律）；多租户客户级主题（服务端阶段进 `modu_config`）。

## 12. 回滚

- 删 `.modu/theme.json` / 清存储键 / 撤销 env 注入 → 立即回平台默认（editorial 纸底 + 默认蓝 + 内置 logo），**无数据迁移**；
- `theme/` 模块单目录可整体摘除（D2 保证物料无依赖）；P0 是等值重构，revert 即回现状。

## 13. 明确不做（⛔）

| 不做 | 理由 |
|---|---|
| 任意 CSS / 样式字符串注入 | 不可校验、不可 diff、XSS 面（D3） |
| 任意布局形态切换（侧栏 ↔ 顶栏） | shell 结构改动；只支持 `layout` 命名单档（`antd-pro` / `editorial`），不开放自由尺寸/CSS（D7） |
| 按用户的个人主题偏好 | MVP 项目统一品牌；若将来做，属「用户偏好」配置，归 workbench 个人中心、只存本机自有库 |
| 物料级主题定制 | 物料样式走物料自己的 props，不进 ThemeSpec（两套机制不混） |
| ThemeSpec v1 含 `mode: dark` | 字段存在但不生效 = 把目标当已生效；v2 再引入（D6） |
| MCP theme 写工具 | 外观走 studio 人工；与 iam.json / ai.json 同为只读先例 |

## 14. 开放问题

1. 登录页在 `auth: none` 档不出现（免登录）——favicon / 标题链路不受影响，但「免登录档的首次视觉」以 workbench 外壳为准，P1 验收时补一条浏览器层断言。
2. preset 是否允许项目自定义扩充（`theme.json` 里内联新 preset）——倾向 v1 不开（白名单更可校验），有真实需求再议。
3. `verify:theme` 独立成脚本还是并入 `verify:shell`——P1 时按断言规模定，倾向独立（shell 已有自己的关注面）。
