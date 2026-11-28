# 产品边界与不做清单

状态：P0 冻结（2026-10-25）
适用：`workflow-server` / `workflow-workbench` / `workflow-studio`

## 一句话

**开源运行期，闭源设计期。** 开源用户不买设计器，也能通过 API/JSON 独立部署并运行
完整审批；闭源设计器只是开源后端的一个客户端。

## 三个仓库

| 仓库 | 许可 | 负责 | 不负责 |
| --- | --- | --- | --- |
| `workflow-server` | Apache-2.0 | 流程定义校验与执行、实例/任务/审批 API、身份与权限、字典、Provider、通知、审计、Outbox、管理 API、契约与 SDK（`packages/sdk`：`npm run gen:sdk` 从 openapi.yaml 生成的 TS 客户端，含契约版本常量与逐 operation 方法） | 流程画布、表单画布、设计期布局与交互 |
| `workflow-workbench` | Apache-2.0 | PC/H5 工作台、审批中心、运行时表单渲染、嵌入组件（Web Component + iframe 兜底）、`admin-lite` 前端 | 流程/表单设计器、服务端私有逻辑 |
| `workflow-studio` | Proprietary | 流程设计器、表单设计器、预览、版本 diff、模拟运行、设计期校验与发布 UI | 运行期执行、权限判定、实例状态、数据库直连 |

## 开源 / 闭源分界

### 开源（随 `workflow-server` 发布）

- 定义、表单、表达式、实例、任务、权限、字典的 **JSON Schema 与 OpenAPI**；
- 定义编译/校验、状态机、审批模式、退回/撤回/转交/加减签、条件/并行/汇合；
- 身份解析与审批人快照、系统角色 RBAC、数据范围、资源 ACL、字段权限；
- Provider 接口与本地/HTTP/混合实现，连通性测试与缓存；
- 字典、审计、Outbox、Webhook、超时与恢复；
- 通知适配器（站内信/邮件/Webhook；飞书/企微/钉钉作为可选适配器）；
- `admin-lite` 后端 API：定义发布、字典、用户/角色/组织、审计、Provider 状态；
- 运行期表单渲染器（`workflow-workbench/packages/form-runtime`）；
- 生成 SDK 与契约测试。

### 开源（随 `workflow-workbench` 发布）

- PC/H5 工作台与审批中心；
- 运行时动态表单（显隐/必填/只读/计算）；
- 嵌入组件与宿主通信协议；
- `admin-lite` 管理界面（不含画布）。

### 闭源（`workflow-studio`）

- 流程画布、节点面板、连线、自动布局、撤销/重做、复制粘贴；
- 表单画布、字段面板、布局、规则编辑；
- 设计期校验、模拟运行、版本 diff、发布向导；
- 设计器专用组件、主题与交互；
- 可选的 license key 与商业分发形态。

**判定规则**：如果一项能力是“运行一条已发布流程所必需”，它必须开源；如果它只服务于
“创建/修改流程定义”，可以闭源。设计器不得持有服务端私有逻辑，也不得直连数据库。

## `admin-lite` 的范围

开源版必须能让用户独立运维，因此包含：

- 流程定义列表、发布、归档、版本查看；导入/导出 JSON 即「创建定义/新增版本」
  与「版本详情」端点（`POST /v1/definitions`、`GET /v1/definitions/{key}/versions/{version}`）；
- 表单版本列表与发布（**不含画布**）；
- 字典与字典项 CRUD（`/v1/admin/dictionaries*`，需 `dictionary:write`）；
- 用户、角色、组织单位、角色成员关系；
- 系统权限与数据范围配置（受保护的内置角色不可删除）；
- Provider 配置、连通性测试、缓存 TTL 与最近检查/错误状态
  （`lastCheckedAt` / `lastError` 随 Provider 配置返回）；Outbox dead 信件重投
  （`POST /v1/admin/outbox/{id}/requeue`）；
- 审计日志查询；
- 触发器（定时 / Webhook 入站，HMAC 验签）管理 API；
- 实例/任务运维视图（只读）与管理终止（`POST /v1/instances/{id}/terminate`，
  需 `instance:terminate`）。

不包含：流程画布、表单画布、设计期规则编排器、设计器预览。

## 明确不做（v1 非目标）

1. **不做 BPMN 2.0 导入/导出**，不做 BPMN 兼容层；图模型是本产品的审批 DSL。
2. **不做通用低代码平台**：不开放任意页面搭建、任意数据建模、任意脚本执行。
3. **不做任意 JS/TS 表达式**：只用 MBEL standard 方言；不执行宿主代码。
4. **不做微服务拆分**：v1 是模块化单体 + 独立 worker，不引入服务网格。
5. **不依赖 Redis / Kafka**：队列是自研 PG outbox 表 + 独立 worker 进程（`apps/worker`，FOR UPDATE SKIP LOCKED 认领、指数退避、重试耗尽进入 `dead` 终态）；文件默认本地磁盘适配器，对象存储走标准 S3 协议。
6. **不做多活/跨地域强一致**：v1 目标是单地域 HA + 备份恢复。
7. **不做旧系统双写**：旧 `oct-edge-functions` 只作黑盒对拍，不做长期双写或反向兼容。
8. **不兼容旧 `/wf` API、`wf_*` 表、文件定义**：新契约为 `/api/v1` 与 `workflow_*`。
9. **不做 SCIM 全量同步**：v1 提供 HTTP Provider 与手动同步，SCIM 二期。
10. **不做移动端原生 App**：H5 + Web Component 嵌入，不维护 iOS/Android 原生客户端。
11. **不做审批数据分析大屏**：只提供实例/任务查询与基础统计；OLAP 分析二期。
12. **不做设计器在线协同编辑**：v1 单人编辑 + 乐观锁，不做多人实时协同。

## 契约所有权

`workflow-server` 是唯一契约所有者：

- `contracts/openapi.yaml` — API；
- `contracts/schemas/workflow-definition.schema.json` — 流程定义；
- `contracts/schemas/workflow-form.schema.json` — 表单；
- `contracts/schemas/workflow-expression.schema.json` — 表达式、函数文件、上下文；
- `@workflow/sdk` — 生成的 TypeScript 客户端。

`workflow-workbench` 与 `workflow-studio` 只依赖发布包，不复制契约、不共享源码。
CI 做三件事：OpenAPI breaking-change 检查、锁定版本的契约测试、对开源 server 镜像的
E2E。

## 兼容矩阵

```text
workflow-workbench 1.x → workflow-server >=1.2 <2.0
workflow-studio  1.x → workflow-server >=1.2 <2.0
```

破坏性变更只能通过新的 API 主版本或 ADR 批准的迁移完成；定义/表单/表达式 Schema
使用 `schemaVersion` 做显式版本化，禁止静默改变既有字段语义。

## 验收底线

- 新仓不出现 `@oct-edge-fns/*`、Deno 运行时依赖、`/wf` 路由、`wf_*` 表。
- `docker compose up` 能独立跑通完整审批闭环。
- 身份只来自 token；任何接口都不接受自报 `actor`/`approver`。
- 工作台 PC/H5/嵌入三种形态通过 E2E；H5 在无 wasm js-string 的浏览器走服务端回退。
- 闭源设计器产出的定义可被开源后端发布并执行。
- 旧系统对拍场景通过，差异全部登记在 deviation register。
