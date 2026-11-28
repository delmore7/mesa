/**
 * 物料层的 UI 依赖**唯一出口**（2026-11-16，M5 收口）。
 *
 * 为什么收：此前 10 个物料文件各自 `from "antd"`——「以后整体换 UI 库」要改 10 个文件，
 * 而契约层（spec/contracts）本来就干净（只 zod），泄漏全发生在实现层。
 * 收口后：换库只改本文件（+ kit.tsx 里的共享组件），物料的 spec 词汇与契约一行不动。
 *
 * 纪律（check-boundaries R9 守着）：`antd` / `@ant-design/*` / `dayjs` 只允许出现在
 * `materials/ui.ts` 与 `materials/kit.tsx`；其它物料文件一律从本文件转引。
 *
 * 注意：本文件只做**转引**，不做包装、不改语义——包装属于 kit.tsx 的职责。
 * `export *` 在 Rollup/Vite 下仍可 tree-shake，构建体积不会因为「全量转引」变大。
 */
export * from "antd";
export * from "@ant-design/icons";
export { default as dayjs } from "dayjs";
export type { Dayjs } from "dayjs";

/*
 * antd 的深层类型（`antd` 根导出没有）：只在这一个文件里出现 `antd/es/*`，
 * 物料侧通过 ui.ts 拿类型，换库时同样只改这里。
 */
export type { Rule } from "antd/es/form";
export type { ColumnsType } from "antd/es/table";
