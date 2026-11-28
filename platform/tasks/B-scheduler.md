# 任务 B（交给 workbuddy）：调度支持 cron / 时区 / 失败告警

## 背景（只读，不要改）
`modu-server/src/runtime.ts` 的 `Scheduler` 只支持 `everyMinutes`：
- 无 cron 表达式；无时区（一律进程本地时间，容器里常是 UTC）；
- 失败被 `.catch(() => {})` 吞掉，没有任何告警或计数；
- 进程重启不补跑，也不记录「上次成功时间」。

## 要做的
1. `ScheduleEntry` 增加可选 `cron`（5 段标准表达式，与 `everyMinutes` 二选一；都缺 → 校验失败）；实现最小 cron 匹配（分/时/日/月/周，支持 `*`、`*/n`、`a,b`、`a-b`），**不要引入第三方依赖**；
2. 增加可选 `timeZone`（IANA），用 `Intl.DateTimeFormat` 计算本地分钟，避免手写时区换算；
3. 每次 tick 记录 `lastRunAt / lastStatus / consecutiveFailures`，失败时 `console.error` 带 schedule id 与错误码；连续失败 ≥3 次后**停止该条调度**并打印醒目告警（不静默重试到天荒地老）；
4. `scripts/verify-runtime.ts` 增 3 条断言：cron 解析（`*/15 * * * *` 与 `0 9 * * 1-5`）、时区（同一时刻 UTC 与 Asia/Shanghai 命中不同）、连续失败停摆。

## 边界
- 只改：`modu-server/src/runtime.ts`、`scripts/verify-runtime.ts`。
- 不碰 outbox（任务 A 的领地）、不碰 batch/命令执行器。
- 不 commit。

## 验收
```
cd /Users/dexter/workspace/modu
npm run typecheck
npm run verify:runtime
```
