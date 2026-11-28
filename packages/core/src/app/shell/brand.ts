/**
 * 外壳左侧那行字（品牌位）—— **转发层**。
 *
 * 实现已下沉到 `theme/brand.ts`：`pages/**`（features 层）也要品牌位，
 * 但 features 不得依赖 shell（check:boundaries R3）。这里保留同名导出，
 * 外壳既有调用方零改动。
 *
 * 取值优先级（2026-10-29 调整，theming.md §5 扩展）：
 *  1. **项目模式下用项目名**（`app.title`）—— 一个项目就是一套独立业务系统，
 *     侧栏显示它自己的名字才对；用户原话：「显示 my-shop 应用名称到 ShellSider 中」。
 *  2. 否则用产品品牌：运行时注入 `__MODU_BRAND__` → 构建期 `VITE_BRAND` → 缺省 `Modu`。
 *  3. theming 之后：theme 的 `brand.name` 显式设置时优先于以上全部。
 *
 * 早期一律显示产品名（「Modu」），理由是「项目全名会被省略号截断」。
 * 那个顾虑仍然有效，所以侧栏给文本加了 `title` 属性（hover 看全名），
 * 但**名字正确性优先于美观**：业务用户看到项目名才知道自己在哪个系统里。
 */
export { DEFAULT_BRAND, currentBrand, productBrand, resolveBrand } from "../../theme/brand.ts";
