# Vendored: workflow-workbench

- 上游：`~/workspace/workflow/workflow-workbench`（独立 git 仓，main）
- 收编上游 commit：main @ 2026-11-22（`feat: render detail table rows in runtime forms` 后）
- 收编日期：2026-11-28；执行：M1 收编（claims L183，docs/requirements/workflow-internalization.md）
- 许可证：Apache-2.0（LICENSE 随仓保留）
- 收编范围：apps（pc/h5/embed/embed-demo）+ packages（client/embed/form-runtime/ui）；**排除** node_modules/dist/.git/.github
- 依赖方向修正：`packages/sdk` 上游只是 README 占位（无 package.json）；SDK 由 workflow-server
  `npm run gen:sdk` 生成到 server 侧 `packages/sdk`，本仓不重复生成。
- studio 耦合断言：上游 workflow-studio 经 `file:` 引用本仓 `packages/form-runtime`——studio
  **不进 Mesa**（专有），该耦合随 studio 留在上游仓；本仓 form-runtime 保持独立可构建
  （`npm test` = node --test packages/form-runtime/test）。
