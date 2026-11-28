# AGENTS.md — workflow-server

许可：**Apache-2.0**。可商用（含 SaaS 与私有化收费）；再分发保留 `LICENSE` 与 `NOTICE`。

工作区根目录若存在 `../AGENTS.md`，那里是许可边界的完整版本；下面只列本仓库必须守住的线。

## 硬边界

- **不引入 copyleft 运行时依赖**。`dependencies` 里出现 GPL / AGPL / LGPL / SSPL / BUSL /
  Commons Clause 先停下讨论；构建期工具（`devDependencies`，不进产物）可接受但要记录。
- **不 vendor 外部源码**。外部项目的源码目录、二进制、反编译产物不进本仓库。
- **外部服务只走网络协议**。对象存储经 `apps/api/src/storage/object-storage.ts` 接口访问，
  独立进程 + S3/HTTP + 可替换。Silo（AGPL-3.0，`pgsty/silo`）按此形态接入时不改变本仓库许可；
  把它链接进 API 进程则视为引入其代码，须停止。
- **契约是唯一事实来源**。`contracts/` 下的 OpenAPI 与 JSON Schema 改动必须同步对拍用例，
  并跑 `npm run contracts:check` 与 `npm run contracts:lint`。

## 依赖引入检查

`npm view <pkg> license` → 是否进产物 → 进程内还是网络调用 → 更新 `NOTICE` 与部署文档。

完成标准：一句话说清"什么许可、怎么调它、再分发时附什么"。说不清就是还没查完。
