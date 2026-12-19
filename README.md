# MESA

**MESA 是可组合的业务应用引擎：用配置描述应用，用运行时执行，用扩展接入企业能力。**

一个应用 = 一份项目目录（`.modu/`）+ MESA 运行时。页面、菜单、模型、逻辑、数据源都是可校验、可版本化的配置，不是散落在代码里的状态。

- 0.8.0 起对外发布口径统一为 MESA：npm 包 `mesa-platform`、命令 `mesa`、环境变量 `MESA_*`；`mesa-platform` 不再提供 `modu` 命令别名，旧 `modu-platform*` 包停止发新版本。
- 磁盘与内部兼容标识（项目目录 `.modu/`、工作区包 `@modu/*`、数据库 `modu_*` schema）暂时不变；新项目/新部署请按 MESA 口径书写。
- 开源核心：Apache-2.0。MESA Pro：私有商业版，提供企业能力与高级内容。
- 当前 base 不包含 MCP 本体；`mesa mcp` 只指路 MESA Pro 的 `mesa-mcp`。

## 两个版次

| | MESA（本仓库） | MESA Pro |
|---|---|---|
| 定位 | 核心引擎 + 单项目运行面 | 企业级运营面 + 高级内容 + MCP |
| 包含 | server、workbench、契约、校验、CLI、备份/审计、单项目库 | cockpit、审批、多数据源连接器、packs、MCP/context、license/签名 |
| 部署 | 自部署 | 私有分发 + license |
| 价格 | 免费 | 商业授权 |

目标边界与迁移状态见 [edition-boundary.md](docs/requirements/edition-boundary.md)。当前采用**形状先行 + 运行时暂缓迁移**：MCP、cockpit UI、packs 生命周期已在 Pro；审批引擎、datasource adapter 工厂、cockpit 数据端点仍由 base 持有（明确 defer，见 [runtime-decision](docs/requirements/edition-boundary.md)）。

## 核心结构

```
modu-server/       运行时：认证、权限、数据代理、命令、调度、审计
modu-workbench/    业务台：业务页面、工作台、嵌入
packages/core/     引擎：页面/逻辑/模型运行时与扩展契约
packages/contracts/ 公开契约：base 与 Pro 的唯一共享 API
<项目>/.modu/      项目配置与事实；CLI 是唯一写者
```

设计约束只有几条，但都是硬约束：

1. **配置只存自有存储**，绝不写进接入数据源。
2. **接入数据源默认只读**；写入必须经受控网关 + 白名单 + 审计。
3. **配置必须可校验**：生成物走「校验 → diff → 应用」，非法配置不落盘。
4. **单写者**：`.modu/` 只经 `mesa` CLI 写；Pro 只编排，不另开写通道。
5. **内核不认识业务**：业务通过物料、规则、数据包和扩展注册进来。

## 快速开始

```bash
npm install
npm run dev:workbench          # 业务台开发服务器
npm run build:workbench        # 构建 workbench 壳
npm run build:server           # 构建 server
./start.sh                     # 一键起 hub + serve（示例项目）
```

常用 CLI：

```bash
mesa new <dir> --id <appId> --title "<标题>"   # 建项目
mesa check --project <dir>                     # 交付态自检
mesa validate <file> --json                    # 校验配置
mesa serve --project <dir>                     # 起服务
mesa build --project <dir> --dist <workbench dist>  # 发布静态包
mesa package --project <dir>                   # 打包纯净部署版 → <dir>/target/
```

## 文档

| 文档 | 内容 |
|---|---|
| [docs/README.md](docs/README.md) | 全量文档索引 |
| [AGENTS.md](AGENTS.md) | 平台纲领、铁律、强制验证 |
| [edition-boundary.md](docs/requirements/edition-boundary.md) | 开源核心 / Pro 的功能边界与迁移 |
| [open-core-split.md](docs/requirements/open-core-split.md) | 仓库拆分、contracts、许可与分发 |
| [docs/handbook.md](docs/handbook.md) | 搭页面、扩展平台、AI 编排 |
| [docs/dsl-guide.md](docs/dsl-guide.md) | PageSpec / 逻辑 / 模型 / 数据源 DSL |
| [docs/deploy.md](docs/deploy.md) | 构建、安装、部署、升级、排障 |

> MESA 不是「万能低代码」：它不重造 BI、工作流或 DDL 平台；外部系统只集成，不替它做。
