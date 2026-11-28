# modu-server

modu 服务端：认证 · 权限 · 数据源代理 · 配置 · 生成 · 审计 · 集成。

## 定位

按 [AGENTS.md](../AGENTS.md) 第二节，server 是三端之一，承载：

- **认证**：JWT（OIDC/JWKS 或本地账号），身份只来自 token
- **权限**：casbin（功能）+ `data_scope` 下推（数据行），RLS 仅可选租户隔离
- **数据源代理**：前端永不直连数据源写入；所有写请求经 modu 服务端（白名单 + casbin + 审计）
- **配置**：modu 自有库（用户/角色/组织/规则/配置/审计），与接入数据源物理隔离
- **生成**：低码页面 / 规则 / 菜单的 spec 校验与存储
- **审计**：超管操作、写入操作、权限变更必须留痕

## 技术栈（规划）

Node.js 24 + TypeScript + Fastify + Kysely + PostgreSQL。

复用 workflow-server 的包（方案 B，见 [backend-reuse-and-permission.md](../docs/requirements/backend-reuse-and-permission.md)）。
2026-10-30 起前两个包已**收编进本仓库**（不再依赖仓库外 `file:` 引用，见
[deployment.md](../docs/requirements/deployment.md)）：

| 包 | 现状 | 用途 |
|---|---|---|
| `@modu/persistence`（原 `@workflow/persistence`） | ✅ 已收编 `packages/persistence` | IAM schema / migration / Kysely 类型 |
| `@modu/providers`（原 `@workflow/providers`） | ✅ 已收编 `packages/providers` | 身份源 Provider（local/http/hybrid） |
| `@workflow/expression-mbel` | 不随迁（MBEL vendor wasm 已在 `@modu/core/src/mbel/vendor/`） | 业务规则表达式（WASM 沙箱） |

modu 自己的域（数据源、低码配置、生成器）在此新增模块，不动 workflow 的流程模块。

## 构建与产物

```bash
npm run dev            # 源码直跑 serve（Node 24 原生 TS；= modu serve）
npm run hub -- --project ../my-shop   # 源码直跑 hub（窄例外 4）
npm run build          # esbuild bundle+minify → dist/modu.mjs（serve/hub 子命令合一）+ 随产物 wasm 资产
npm run start:dist     # 产物直跑（独立于 node_modules，可整目录复制分发）
npm run build:binary   # bun compile 单文件二进制 → dist/bin/modu-<platform>（默认原生；all 出三平台，需外网）
./dist/bin/modu-darwin-arm64 serve   # 单文件直接跑（wasm 已内嵌）
./dist/bin/modu-darwin-arm64 hub --project ../my-shop --dist <workbench dist>
```

产物纪律由 `npm run verify:server`（bundle：可启动/行为等价/无 sourcemap/独立于 node_modules）与
`npm run verify:binary`（二进制：三平台文件头校验/原生单文件启动/行为抽查/hub 子命令）守护，
见 [deployment.md](../docs/requirements/deployment.md)。

## 当前状态

命令管道（P6）已落地：`POST /api/cmd/:name` 是「用户输入/外部来源 → 中间处理 → 落库」的唯一控制器，
UoW 事务 + 幂等 + 审计 + outbox 落 modu 自有库（PGlite）。落地后：

- 铁律 2 的「写入受控通道」由这里提供
- 铁律 7 的权限判定在服务端执行（前端 casbin 仅 UX）
- 铁律 9 的「浏览器不能直连的数据源」经这里网关
