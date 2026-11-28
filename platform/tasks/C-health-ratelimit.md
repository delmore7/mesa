# 任务 C（交给 trae）：/health 可观测 + 登录限流

## 背景（只读，不要改）
- `/health` 只有 `ok/appId/commands/version`，看不到调度与 outbox 积压；
- 登录端点（`POST /api/auth/login`）没有失败计数/锁定，可被无限尝试。

## 要做的
1. `/health` 增加 `observability` 字段：`schedules: {count, ids, failing}`、`outbox: {pending, deadLettered}`（用现有 store 查询；查不到就给 `null`，不要抛错）；
2. 登录限流：同一 `username` + 来源 IP 连续失败 5 次 → 锁 60 秒，返回 429 与 `retryAfterSeconds`；成功登录清零；实现放 `modu-server/src/loginGuard.ts`（内存 Map 即可，注明单进程语义）；
3. 新增门禁 `scripts/verify-ratelimit.mjs`（6 条断言：5 次失败后 429、锁定期正确、成功后清零、不同用户互不影响、/health 字段存在、缺省无锁）+ 注册 `verify:ratelimit` 到 package.json；并在 `AGENTS.md` 门禁清单加一行。

## 边界
- 只改：`modu-server/src/main.ts`（路由接线）、新增 `loginGuard.ts`、`scripts/verify-ratelimit.mjs`、`package.json`、`AGENTS.md`。
- 不碰 runtime.ts / logicService.ts / outbox / 调度。
- 不 commit。

## 验收
```
cd /Users/dexter/workspace/modu
npm run typecheck
npm run verify:server
npm run verify:ratelimit
```
