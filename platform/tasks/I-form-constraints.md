# 任务 I（交给前端 agent）：表单字段约束

> 规划出处：[docs/requirements/relations-aggregation-forms-roadmap.md](../../docs/requirements/relations-aggregation-forms-roadmap.md) §6 · 排期 **W6** · 泳道 **人2** · **依赖 G 已合入**（同文件 `data.tsx` 串行）

## 背景（只读，不要改）

- `packages/core/src/spec/contracts/data.ts:145-170`：`DataForm` 的字段对象只有 `name/label/required/type/options/dict`，**没有 min/max/regex/precision/联动**。后果：财务人事类强校验业务只能整页走自定义 JS 逃生舱。
- `validateSpec`（`spec/catalog.ts`）是**一份实现同时服务 CLI 校验 / CI 门禁 / 运行时渲染**——这是平台最值钱的资产，本任务必须走它，**不许另写一套校验**。
- 全仓无 `Intl` / `NumberFormat`：现状千分位与货币格式不存在。

## 要做的

1. 契约加 **8 个可选键**（全可选 ⇒ 现存 spec 一字不改仍通过）：
   - `min` / `max` / `step` / `precision`（与 H 的 `decimal` 联动：字段 `precision` 不得超过列的 `scale`）
   - `pattern` / `maxLength`（身份证、统一社会信用代码、手机号）
   - `unit` / `currency` / `format`（展示与解析口径，走 `Intl`，中文 locale 显式指定）
   - `requiredIf` / `visibleIf`（值环境 `$form.<field>`）
2. `DataForm` 按新键渲染与预检；选项类字段的字典口径不变。
3. **边界断言（写进 `scripts/verify-authoring.ts`）**：
   - `requiredIf` / `visibleIf` 表达式**只能引用 `$form`**，引用 `rules` 或跨行数据必须被 `validateSpec` 拒绝（否则页面又开始藏业务判断，违铁律 4）。
   - 前端约束**不改变**命令 `validate/decide` 槽的调用——服务端仍是唯一裁决者（断言方式：关掉前端约束，同一请求的服务端结论不变）。
4. 文档级注释写清判据：**能表达成「这个输入框的上界是多少」的归 modu，需要知道「这个节点该显示哪几个区块」的归外部 workflow 引擎**（§6.3，铁律 8）。

## 边界

- 只改：`packages/core/src/spec/contracts/data.ts`、`spec/materials/data.tsx`（**仅** `DataForm` 区）、`scripts/verify-authoring.ts`。
- 不改：`spec/catalog.ts` 的实现结构（只加契约项）、服务端、`models/*`、docs。不 commit。

## 验收

```
cd /Users/dexter/workspace/modu
npm run typecheck
npm run verify:authoring
npm run verify:check
npm run verify:dsl
```

全绿。交付需附：一个「引用 rules 的 visibleIf 被拒」的最小 spec 样例。
