# packages/embed

说明文档包：嵌入入口（Web Component + iframe bridge）的实际实现位于
`apps/embed`（构建产物 `apps/embed/dist/workflow-embed.js`）。

Custom elements:

| 元素 | 必需属性 | 嵌入内容 |
| --- | --- | --- |
| `<workflow-workbench>` | `src` | 完整 PC 工作台 |
| `<workflow-approval>` | `src` + `instance-id` | 单实例审批详情（`/instances/{id}`） |
| `<workflow-form>` | `src` + `definition-key` | 发起表单（`/definitions/{key}/start`） |

公共属性：`token`（property，postMessage 注入，绝不进 URL/attribute）、
`api-base`、`height`、`title`。事件：`workflow-ready`、`workflow-error`。
完整契约见根 README 的 Embedding 小节。
