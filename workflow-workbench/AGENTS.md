# AGENTS.md — workflow-workbench

许可：**Apache-2.0**。可商用（含 SaaS 与私有化收费）；再分发保留 `LICENSE`。

工作区根目录若存在 `../AGENTS.md`，那里是许可边界的完整版本；下面只列本仓库必须守住的线。

## 硬边界

- **不引入 copyleft 运行时依赖**。打进 `dist/` 的东西决定义务：`dependencies` 命中
  GPL / AGPL / LGPL / SSPL / BUSL 先停下讨论；构建期工具（如 Vite 链上的 MPL 组件）
  不进产物，可接受但要记录。
- **不 vendor 外部源码**，不从设计器仓库拷代码过来。
- **闭源边界由 CI 守住**：`workflow-studio` 的源码不得出现在本仓库
  （`npm run check` 会检查这一点）。设计器是专有许可，不能随开源产物分发。
- **只消费契约**。API 形状来自 `workflow-server/contracts/`，不复制、不分叉、不在前端
  重建一套类型定义。
- **权限在服务端判定**。前端按可见性/可操作标记做体验降级，授权本身由 API 决定。

## 验证

`npm test`、`npm run typecheck`、`npm run build`、`npm run check`。
