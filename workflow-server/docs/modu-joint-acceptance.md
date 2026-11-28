# modu × workflow 联合验收清单

> 对应 `docs/modu-integration-proposal.md` §5 + modu `workflow-binding.md` §10.4。每项给出可执行命令与通过判据。
> **前置已全部满足（2026-11-07）**：引擎侧 E1-E5 完成；modu 侧 M1-M4 全部交付
> （claims L14/L16-L19 `delivered`；hook 验签按引擎信封格式 + ReconcileWorker 对账 job +
> workflowCompiler v1 + embed 物料）。**当前状态：可立即进入联调验收。**

## 场景 0 · modu 侧应用边界（§8 验收 1-6，modu 主导、引擎配合）

1. 应用侧搜不到引擎 URL/token（引擎地址只进服务端配置与 SecretStore）；
2. 编译逐字段一致（M3 编译器 + [mbel-alignment.md](mbel-alignment.md) 34/34 语义前提）；
3. 投影行 `running` 时拒改业务单（modu 侧状态机守卫）；
4. hook 重放幂等（dedupeBy 命中 → 200 duplicate 零新写）+ 伪造签名拒（401）；
5. 待办工作台免登录嵌入（embed 物料 + postMessage 桥，token 不落 URL）；
6. 引擎宕机时投影标「未对账」而非误判（ReconcileWorker 守卫）。

## 场景 1 · 身份（modu = IdP，引擎零密钥）

引擎配置（compose 样例见 `deploy/docker-compose.yml` 注释段）：

```bash
AUTH_JWKS_URL=https://modu.example.com/.well-known/jwks.json
AUTH_ISSUER=https://modu.example.com
```

步骤与判据：

1. modu 以 RS256 铸 token（`sub` = 引擎租户用户 id，`iss` = 上述 issuer）；
2. `curl -H "authorization: Bearer $TOKEN" $ENGINE/v1/me` → 200，且 `subject` 与 `sub` 一致；
3. 走一次完整审批链：modu 发起（`POST /v1/instances`）→ 引擎审批（`approve`）→ 完成；
4. **判据**：引擎日志无签名错误；modu 全程不持有引擎侧任何密钥（引擎未配 `AUTH_SECRET`）；
5. 负例：篡改 token payload 任一字节 → 401；`iss` 不符 → 401。

## 场景 2 · 签名（modu hook 验签）

前置：引擎配 `OUTBOX_WEBHOOK_SECRET` + `OUTBOX_WEBHOOK_URL` 指向 modu hook；
信封规范：[webhook-envelope.md](integration/webhook-envelope.md)。

| 用例 | 操作 | 判据 |
|---|---|---|
| 正确签名 | 触发一次 `withdraw` | modu hook 200，业务状态收敛，`x-workflow-delivery` 落审计 |
| 无签名 | 去掉签名头直发 | 401 + 审计 |
| 坏签名 | 篡改签名一个字节 | 401 + 审计 |
| 过期时间戳 | 重放 >300s 前的报文 | 401 + 审计 |
| 重复投递 | 同 delivery id 重发 | 200 duplicate，零新写 |

引擎侧自身回归：`API_BASE_URL=… SMOKE_WEBHOOK_SECRET=… npm run api:smoke`
（trunk/webhook 断言：到达 ≤15s、HMAC 验签、时钟窗、envelope-version）。

## 场景 3 · 对账（停 webhook，只留轮询）

1. 停掉 modu hook（或引擎侧撤下 `OUTBOX_WEBHOOK_URL` 重启）；
2. modu 走一次完整审批链；其投影状态列初始 `running`；
3. modu 对账 job 轮询 `GET /v1/instances/{id}`（带 modu 侧 token）；
4. **判据**：状态列在对账周期内收敛到终态；引擎不可达时投影标「未对账」而非误判。

## 场景 4 · 编译（M3 落地后）

1. 取引擎 definition JSON（如 `GET /v1/definitions/expense-approval/versions/1.0.0`）；
2. modu 编译器生成表单物料 + 流程声明；
3. **判据**：modu 渲染表单与引擎表单逐字段一致；构造一个超出子集的字段
   （如 `widget: "detailTable"` 若不在白名单）→ 编译期失败并列出字段名；
4. 表达式语义前提：MBEL 双端对拍 34/34 一致（[mbel-alignment.md](mbel-alignment.md)），
   升级任一端 wasm 后必须复跑。

## 验收记录

| 场景 | 日期 | 结果 | 记录人 |
|---|---|---|---|
| 1 身份 | 待定 | — | — |
| 2 签名 | 待定 | — | — |
| 3 对账 | 待定 | — | — |
| 4 编译 | 待定 | — | — |
