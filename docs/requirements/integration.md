# L3 外部系统集成：BI 报表 · 工作流 · SSO

> 状态：🟡 部分实现（界面嵌入可用；**SSO 走 OIDC 验签通道已落地（环境门控，正例未进门禁）**；
> **事件集成出向（outbox → Webhook，带头凭据/HMAC 可选）与入向（`POST /api/hooks/<id>`，
> Bearer 或 HMAC 签名二选一/组合，claim L14 + L17）均已落地**；数据集成只有「手工声明 REST 资源」这一半）
> 相关代码：`packages/core/src/pages/business/external-frame/index.tsx`、`packages/core/src/lowcode/menuStore.ts`、`packages/core/src/micro/embed.ts`
> 深化：工作流这一条的绑定契约、物料清单与前置件见 [workflow-binding.md](workflow-binding.md)（本文保持三类集成的总纲）。

---

## 1. 目标

工作流平台、BI 报表平台是**外部系统**，modu 不重造，只需**能集成**。集成方式分三类，按场景选择：

| 类别 | 手段 | 适用 |
|---|---|---|
| **界面集成** | iframe / 微前端 / 反向代理 | 把外部页面嵌进 modu，或把 modu 嵌进外部 |
| **数据集成** | 读对方 API / 读对方库 / 对方推送 | 数据要进 modu 的列表、报表、待办 |
| **事件集成** | Webhook / 消息订阅 | 外部状态变化要触发 modu 动作 |

配套刚需：**SSO 单点登录**（避免两套账号）。

## 2. 现状

| 能力 | 现状 | 位置 |
|---|---|---|
| 外链页面嵌入 | ✅ 菜单 `kind=link` + `ExternalFrame` iframe | `lowcode/menuStore.ts` / `pages/business/external-frame/index.tsx` |
| 嵌入 modu 到宿主 | ✅ `?embed=1` + postMessage 桥（宿主来源白名单 `VITE_EMBED_PARENT_ORIGIN`） | `micro/embed.ts` |
| 微前端（wujie / micro-app / qiankun） | 🟡 只做到「`?embed=1#/path` 可当子应用地址加载」（`components/EmbedModal.tsx` 给的是地址，不是适配层）；postMessage 桥在这些宿主内**未实测** | — |
| SSO（OIDC） | 🟡 **服务端已实现、正例无门禁**：`MODU_OIDC_ISSUER` 设置后用 jose `createRemoteJWKSet` 验签 id_token（`modu-server/src/jwtAuth.ts` 的 `verifyOidc`），端点 `POST /api/auth/oidc`（`modu-server/src/main.ts`），`sub`/`preferred_username` 按现有 IAM users 匹配（`logicService.ts` 的 `loginOidc`，**不自动建号**）。`verify:runtime` 只钉「未配置 → 404」这条负例，真 JWKS 验签与映射正例未测 | `modu-server/src/jwtAuth.ts` / `main.ts` |
| SSO（JWT 透传 / CAS / SAML） | ❌ 无（CAS/SAML 明确不做，见 §3.4） | — |
| 数据集成 API | 🟡 只能手工声明 REST 资源 | `rest/` |
| 事件集成 · **出向** | ✅ outbox 至少一次投递 → 集成 `events` / `MODU_OUTBOX_WEBHOOK`（退避、死信、单活认领），`verify:runtime` §5 钉；投递按集成 `auth` 带头（bearer/apiKey/hmac 引擎信封，值走 SecretStore，解析失败不降级匿名——claim L17，2026-11-07） | `modu-server/src/runtime.ts` |
| 事件集成 · **入向** | ✅ `POST /api/hooks/<id>`（多应用 `/api/app/<appId>/hooks/<id>`）：Bearer-from-env **或 HMAC 签名**（引擎信封 `sha256=<hex(HMAC(secret,"<ts>.<body>"))>`，timing-safe + 时钟窗 300s，两者可组合；claim L14 + L17，2026-11-07）+ 落表（models.json 真表白名单 + `dedupeBy`）或**落命令**（payload 注入 slot，`actor` 判权，2026-11-25）+ 全量审计 | `modu-server/src/hooks.ts` |

## 3. 设计

### 3.1 界面集成

#### A. 外部系统 → 嵌入 modu（已有）

- 宿主 iframe 指向 `https://modu/?embed=1#/path`。
- 双向通信走 `oct-modu:*` 协议（详见 [requirements/embedding.md](embedding.md)，共 4+4 条消息含 `error`/`env`）。
- 支持导航、只读、主题、运行时 env 注入。

#### B. modu → 嵌入外部系统（已有雏形，需增强）

- 菜单 `kind=link` + URL → `ExternalFrame` 用 iframe 展示。
- **增强点**：
  1. **参数透传**：打开 BI 报表时带时间范围、组织 id、筛选条件（URL query 或 postMessage）。
  2. **高度自适应**：与外部系统约定高度上报协议（如果对方支持）。
  3. **SSO 票据传递**：通过 URL 一次性 ticket 或 postMessage 注入 token，避免二次登录。
  4. **宿主来源白名单**：`VITE_EMBED_PARENT_ORIGIN` 限制哪些宿主可嵌入本应用（postMessage 只在可信来源收发）；「modu 嵌外部系统」方向的域白名单**尚未实现**。

#### C. 反向代理（推荐用于同域部署）

- modu 服务端把 `/bi/*` 反代到 BI 平台，`/workflow/*` 反代到工作流平台。
- 好处：同源 → 无跨域、无 CORS、Cookie/SSO 可直接复用、iframe 不受 `X-Frame-Options` 限制（同源）。

### 3.2 数据集成

| 方式 | 实现 | 适用 |
|---|---|---|
| **读对方 REST API** | 新增 `external-api` kind：baseUrl + 资源 + 字段映射 + 参数模板 | BI 取数、工作流待办列表 |
| **读对方数据库** | 作为普通 `pg-direct` / `postgrest` 数据源接入 | 对方允许只读账号时最省事 |
| **对方推送** | modu 服务端提供 Webhook 端点 | 状态变更通知（审批通过/驳回） |
| **中间库/数仓** | 对方 ETL 到共享库，modu 读库 | 数据量大、实时性要求低 |

#### `external-api` kind 设计

```ts
{
  kind: "external-api",
  baseUrl: "https://bi.example.com/api",
  resources: [{
    name: "sales_report",
    path: "/reports/sales",
    method: "GET",
    params: { org: "${user.orgId}", from: "${filters.from}", to: "${filters.to}" },
    responseShape: "array",
    fields: [ { name: "month", kind: "string" }, { name: "amount", kind: "number" } ]
  }]
}
```

- 参数支持变量插值（用户组织、页面筛选），复用 `expr.ts`。
- 字段需人工声明（同 `datasources.md` 的 overlay）。
- 只读（GET）；写外部系统走「动作 + 服务端代理」，不在数据源层做。

### 3.3 事件集成（Webhook）

```
外部系统（工作流） --审批完成--> POST /modu/api/hooks/workflow
                                     ├─ 校验签名（HMAC / 共享密钥）
                                     ├─ 幂等（event_id 去重）
                                     ├─ 写 modu 自有库（事件表）
                                     └─ 触发规则/通知（可选）
```

- 端点由 modu 服务端提供，前端不参与。
- 签名密钥存服务端环境变量，不进前端产物。

**integration ↔ slot（2026-11-25，最小通路）**：平台不新增第二条 I/O 通道，两个方向各用一个既有原语——
- **slot → integration**：命令插槽的 `{ "call": "<integration-id>", "with": {...}, "into": "..." }`
  （事务内零网络；`effect:"write"` 只在 `afterCommit`）。
- **integration → slot**：`.modu/hooks.json` 的 `command` 目标。入向 webhook 认证通过后，`payload`
  直接成为命令 `input`（固定加 `event`），由六个插槽做校验/决策/写库/再调集成；与落表目标 `into` 互斥。
  `actor` 显式声明时按该 IAM 身份判权与数据范围，缺省 `hook:<id>` 不凭空获得权限。
  这样“外部事件拦截/改写”留在插槽配置里，平台只负责认证、投递与审计。

### 3.4 SSO 单点登录

| 方案 | 适用 | 说明 |
|---|---|---|
| **OIDC** | 有统一身份平台 | modu 作为 RP，标准授权码流程；推荐 |
| **JWT 透传** | 宿主已有登录态 | 宿主把 JWT 通过 `oct-modu:env` 或 URL ticket 传给 modu；modu 服务端验签 |
| **CAS / SAML** | 传统企业 | 兼容成本高，仅在必须时做 |

**关键约束**：
- token 不落 URL（用一次性 ticket 换 session，或 postMessage 注入）。
- 服务端校验签名与过期，前端只持有短期会话。
- 与 `modu_user` 建立映射（外部 subject → 本地 user：`id === sub` 或 `username === preferred_username`，
  `modu-server/src/logicService.ts` 的 `loginOidc`）。**当前要求先 provisioning**：IAM 里没有这个身份即 403「用户未 provisioning」，**不自动建号**——「首次登录自动建号」是待议设计，不是现状。

## 4. 适用矩阵（决策用）

| 外部系统 | 界面集成 | 数据集成 | 事件集成 | SSO |
|---|---|---|---|---|
| BI 报表 | ✅ 主 | 🟡 补（取聚合数） | ❌ | ✅ 必须 |
| 工作流/流程 | ✅ 主（待办工作台） | ✅ 必须（待办数/状态） | ✅ 必须（结果回调） | ✅ 必须 |
| 其他业务系统 | 🟡 按需 | ✅ 主 | 🟡 按需 | ✅ 必须 |

## 5. 验收标准

1. modu 菜单点开 BI 报表，自动带上当前组织与时间范围，无需二次登录。
2. modu 首页能显示「我的待办 N 条」，数据来自工作流平台 API。
3. 工作流审批完成后，modu 对应记录状态自动更新（Webhook）。
4. 从宿主 SSO 进入 modu，无需输入账号密码，用户信息正确。
5. 未在白名单的外部域无法被嵌入（安全断言）。

## 6. 分阶段

| 阶段 | 内容 |
|---|---|
| P3-a | ~~SSO（OIDC）~~ **OIDC 已落**（验签 + 映射 + 端点 + 「未配置 404」负例）；**剩余**：真 JWKS 验签正例进门禁、外部用户 provisioning 便捷通道（或自动建号的口径决策）、JWT 透传与 CAS/SAML |
| P3-b | 外部页面参数桥（URL 参数 + postMessage）+ 白名单 |
| P3-c | `external-api` 数据源 kind + 字段 overlay |
| P3-d | Webhook 端点 + 幂等 ✅（L14）+ HMAC 验签 / 出向凭据头 ✅（L17，2026-11-07）；**剩余**：对账调度 → [workflow-binding.md](workflow-binding.md) §10.1-C（L17 ③） |
