# plugin-kit：插件宿主三面样例（B5）

> 宿主 API 冻结的验收载体（architecture §13-B5）：**一个示例项目跑通三类真实插件**。
> 门禁：`npm run verify:plugins-showcase`（真 serve + 命令执行 + 直查真表）。

## 三个插件

| 插件 | 面 | 载体 | 真实业务 |
| --- | --- | --- | --- |
| `ticket-route` | 流程节点 | `.modu/scripts/ticket-route.js`（`surface:"server"`，compute 插槽） | 金额 ≥ 10000 或紧急 → manager/P1，否则 ops/P3 |
| `ticket-enrich` | 数据源面派生 | `.modu/scripts/ticket-enrich.js`（`surface:"server"`，afterCommit 插槽，**ctx.db**） | 按紧急度写 SLA 派生表 `modu_app.ticket_sla`（声明能力 `db`） |
| `ticket-board` | 物料面 | `.modu/scripts/ticket-board.js`（`surface` 缺省 = UI 组件） | 看板卡片排序/展示（hub 侧加载，不进 server 装载面） |

启用清单：`.modu/extensions/business/ticket-kit.json`（只管理 server 插件 + 能力/权限声明；
UI 脚本是另一条加载面——清单管不到 UI）。

## 跑法

```bash
node modu-server/src/cli.ts check --project examples/plugin-kit   # 静态校验（清单/能力/权限对账）
node modu-server/src/cli.ts serve --project examples/plugin-kit    # 起服务
# POST /api/cmd/ticket.create  { "input": { "title": "…", "amount": 12000, "urgency": "normal", "ownerId": "u-op" } }
```

## 为什么是这三个

宿主 API（manifest + SlotHandler ABI + 主机生命周期 + 签名档）要对**所有扩展面**成立，
而不是只对「命令插槽」成立：流程节点验证 ABI 与 derived 回填；数据源面验证能力声明与
`ctx.db` 派生（声明 ↔ 源码对账）；物料面验证「清单管不到 UI」的两条加载面分离。
