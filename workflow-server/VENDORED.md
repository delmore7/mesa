# Vendored: workflow-server

- 上游：`~/workspace/workflow/workflow-server`（独立 git 仓，main）
- 收编上游 commit：`bbe1ee834d1880fb05aa5b5d18d97d23a246b36d`（2026-11-22）
- 收编日期：2026-11-28；执行：M1 收编（claims L183，docs/requirements/workflow-internalization.md）
- 许可证：Apache-2.0（LICENSE/NOTICE 随仓保留；MBEL wasm 与 @aws-sdk/client-s3 归属见 NOTICE）
- 收编范围：全部源码 + contracts + conformance + deploy + docs；**排除** node_modules/dist/.git/.github
- 与上游的关系：mesa 是收编后的唯一活跃演进线；上游仓保留为历史参照。改这里不改上游。
- 已删除：`packages/contracts/`（上游空目录，无 package.json，死重）
- 已知陈旧点（收编时原样保留，修不修由 Mesa 演进决定）：README 的 MBEL 版本行写 v0.3.7，
  与 `packages/expression-mbel/wasm/BUILD.md`（v0.5.0）矛盾——以 BUILD.md/worker.ts 为准
  （Mesa 侧 `packages/core/src/mbel/vendor/` 钉的是同一 v0.5.0 工件、同 SHA-256）。
- 边界：`docs/boundary.md`（随仓）继续有效：开源运行期、闭源设计期；studio（专有）不进 Mesa，
  作为 API 客户端经发布接口对接。
