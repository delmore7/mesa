# 任务 A（交给 qoder）：挂载 OutboxWorker

## 背景（只读，不要改）
`modu-server/src/runtime.ts` 已实现 `OutboxWorker`（至少一次、指数退避、死信），但全仓库没有任何地方 `new OutboxWorker(...)`。
结果：命令产生的领域事件只写进 `modu_outbox` 表，永远不会被投递。

## 要做的
1. 在 `CommandService.create`（`modu-server/src/logicService.ts`）里实例化并启动一个 OutboxWorker，生命周期跟随 service（`close()` 时 `stop()`）；
2. 投递函数：把 outbox 行交给已注册的集成/事件消费者；若暂无消费者，至少实现「HTTP webhook 配置存在则 POST，否则标记 delivered=noop 并记录」——不要发明新配置格式，复用 `.modu/integrations.json` 或环境变量 `MODU_OUTBOX_WEBHOOK`（若都没有 → 记 `skipped_no_consumer`，不算失败）；
3. 失败按已有退避逻辑重试，超过 maxAttempts 进死信；
4. 在 `scripts/verify-runtime.ts` 增 2 条断言：① 命令产生事件后 worker 能被调用并成功标记；② 投递失败 → attempts+1 且重试时间前进。

## 边界
- 只改：`modu-server/src/runtime.ts`、`logicService.ts`、`scripts/verify-runtime.ts`（必要时 `main.ts` 仅限启动/关闭接线）。
- 不改：调度器、batch、MCP、UI、文档（文档由主会话写）。
- 不 commit。

## 验收
```
cd /Users/dexter/workspace/modu
npm run typecheck
npm run verify:runtime
```
两条门禁全绿，且 `git diff --stat` 只含上述文件。
