# 事件回传信封规范（Webhook Envelope）· v1

> **规范源：本文。** 引擎（workflow-server）→ 集成方的事件回传格式以本文件为准。
> 集成方文档（如 modu `workflow-binding.md`）引用本文并记录对拍结果；
> **演进本协议 = 修改本文 + 集成方文档同批修改**，单边修改视为漂移（冻结承诺）。
> 状态：**冻结 v1**（2026-11-07）。演进规则见 §6。

## 1. 投递请求

```
POST <OUTBOX_WEBHOOK_URL>
x-workflow-event: <event_type>            -- 事件类型（如 instance.started）
x-workflow-delivery: <uuid>               -- 投递 id（接收方幂等对账键）
x-workflow-timestamp: <unix 秒>           -- 签名时间戳（防重放）
x-workflow-signature: sha256=<hex>        -- HMAC-SHA256(secret, "<ts>.<body>")
x-workflow-envelope-version: 1            -- 信封版本（当前固定为 1）
content-type: application/json
```

- `secret = OUTBOX_WEBHOOK_SECRET`（引擎侧环境变量）。
- 签名串：**`"<timestamp>.<body>"`** —— 十进制秒时间戳、一个点、原始请求体字节（UTF-8）。
  接收方必须用收到的原始 body 字节重算（不能先 JSON.parse 再序列化）。
- 比对使用 timing-safe 等值（如 Node `crypto.timingSafeEqual`）。

## 2. 未配置 secret 的降级形态

未配置 `OUTBOX_WEBHOOK_SECRET` 时引擎**不签名**（无 `x-workflow-timestamp` /
`x-workflow-signature` / `x-workflow-envelope-version` 头）。此形态下接收方只能把
回传当「叫醒铃」，权威状态以轮询 `GET /v1/instances/{id}` 为准（对账模型见
`docs/integration-readiness.md`）。**生产部署必须配置 secret。**

## 3. 接收方规范（非引擎职责，属集成方实现清单）

1. **先验签，后查业务幂等**：`|now − ts| ≤ 300s` 时钟窗；窗外或坏签名一律 401 并落审计。
2. **业务幂等由接收方负责**：以业务去重键（如 `dedupeBy` 列）实现「至少一次投递 ×
   幂等消费 = 恰好一次效果」；`x-workflow-delivery` 全量落接收方审计作对账键。
3. 重复投递（同 delivery id）预期返回 2xx（如 200 duplicate），不产生新写入。
4. 响应非 2xx 或超时，引擎按指数退避重试（最多 5 次），耗尽进 `dead` 终态；
   排障端点：`GET /v1/admin/outbox`（计数）、`POST /v1/admin/outbox/{id}/requeue`（重投）。

## 4. 事件体（body）

```json
{
  "id": "01J...",                  // 投递 id，与 x-workflow-delivery 相同
  "tenantId": "1111...",
  "aggregateType": "workflow_instance",
  "aggregateId": "01J...",         // 实例 id
  "eventType": "instance.started",
  "payload": { ... },              // 事件载荷（随事件类型变化）
  "occurredAt": "2026-11-07T12:00:00.000Z"
}
```

`payload` 结构随 `eventType` 演进属于**向后兼容追加**，不构成信封版本变更。终态事件
`instance.completed` / `instance.failed`（2026-11-29 起，J4-3）已入事件集合，payload 携带
`businessKey` / `definitionVersionId` / `reason` / `actorId` 等随事件类型变化的字段；
事件类型是开放集合，接收方按 `eventType` 分派。

## 5. 示例

```bash
# 引擎侧投递（引擎执行；此处展示接收方将收到什么）
POST /hook HTTP/1.1
x-workflow-event: instance.started
x-workflow-delivery: 0192a0b1-c2d3-7e4f-8a5b-6c7d8e9f0a1b
x-workflow-timestamp: 1762521600
x-workflow-signature: sha256=9f2a...（HMAC-SHA256(secret, "1762521600.{\"id\":...}")）
x-workflow-envelope-version: 1
content-type: application/json

{"id":"0192a0b1-...","tenantId":"11111111-...","aggregateType":"workflow_instance",
 "aggregateId":"0192...","eventType":"instance.started","payload":{...},
 "occurredAt":"2026-11-07T12:00:00.000Z"}
```

接收方验签（Node）：

```js
import { createHmac, timingSafeEqual } from "node:crypto";
const expected = "sha256=" + createHmac("sha256", SECRET)
  .update(`${req.headers["x-workflow-timestamp"]}.${rawBody}`).digest("hex");
const ok = expected.length === sig.length && timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
```

## 6. 演进规则（冻结条款）

- 当前版本 **v1**。新增**可选**请求头或 `payload` 字段属向后兼容，允许单侧先行
  （接收方必须容忍未知头/未知字段）。
- 任何**破坏性**变更（改签名算法、改头语义、删字段）= 信封 **v2**：必须修改本文 +
  集成方文档同批改，且引擎按版本头并行投递过渡期。
- 引擎侧实现：`apps/api/src/outbox-worker.service.ts`（`deliver()`）；
  验签示例与通知渠道（按渠道 `secret` 签名）实现：`apps/api/src/notification-channel.service.ts`。
