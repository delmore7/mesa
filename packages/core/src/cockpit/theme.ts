/**
 * 驾驶舱的视觉令牌（P1，2026-11-04）。
 *
 * 原型的视觉语言是「纸底 + 深玉强调 + 宋体标题」。这里先落**现有 ThemeSpec 能表达的**部分：
 * 主色/语义色/表面色/圆角（theming.md D7：只做 token 级，不做布局与字体切换）。
 * 字体与 56/224 壳在 P3 单独立项，届时先扩 theming.md 再改这里。
 *
 * 为什么不用 workbench 的项目主题：驾驶舱是实施人员的工作台，不是业务系统；
 * 它需要稳定的辨识度（一打开就知道在评审面），而不是跟随每个项目的品牌色。
 * 这也是「驾驶舱产物不含业务页面」的视觉侧对应。
 */
import type { ThemeSpec } from "../theme/tokens.ts";

export const COCKPIT_THEME: ThemeSpec = {
  version: 1,
  colors: {
    primary: "#1c6553",
    success: "#3f7a5f",
    warning: "#a9691f",
    error: "#a9463b",
    info: "#416b8c",
  },
  surfaces: {
    layoutBg: "#f3f1ea",
    containerBg: "#fffdf8",
    siderBg: "#fffdf8",
    headerBg: "#fffdf8",
    border: "#e3dfd3",
  },
  radius: 10,
  density: "default",
  typography: "editorial",
  layout: "editorial",
};
