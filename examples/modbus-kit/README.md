# modbus-kit：外部 kind（贡献面）接入样例（S4）

> 一等公民 kind 的验收载体：**能力面（外部进程登记）+ 逻辑面（slot 脚本派生）**在同一项目跑通。
> 门禁：`npm run verify:kind-plugins`（真 serve + mock 网关 + 停用降级）。

## 结构

| 文件 | 作用 |
| --- | --- |
| `gateway.mjs` | **mock Modbus 网关**（T2 进程外）：把寄存器解码成行，说「数据代理上游协议」（PostgREST 只读子集） |
| `.modu/extensions/business/modbus-kit.json` | contributes：`face:"datasource", kind:"modbus", endpoint, capabilities:["read","introspect"]` |
| `.modu/datasources.json` | `kind:"modbus"` 数据源条目（无 baseUrl——端点由清单 contributes 兜底） |
| `.modu/scripts/registers-sync.js` | 逻辑面插件（afterCommit）：读网关 → `ctx.db` 写 `modu_app.register_snapshots` |
| `.modu/commands.json` | `registers.snapshot`：afterCommit 插槽 → 派生落库 |

## 跑法

```bash
MODBUS_GATEWAY_PORT=8610 node examples/modbus-kit/gateway.mjs          # mock 网关
node modu-server/src/cli.ts serve --project examples/modbus-kit         # 平台
# 读数据（外部 kind 通道）：
#   GET  /api/data/modbus-main/registers            （多应用前缀加 /api/app/modbus-kit/）
# 跑派生（插件读网关 + 落库）：
#   POST /api/cmd/registers.snapshot  {"input":{"key":"snap-1"}}
# 停用 kind：把 modbus-kit.json 的 enabled 改为 false，重启 serve → 数据读显式报「kind 不在已注册外部表」
```

## 为什么这样分层

- **能力面**（寄存器读取/连接/凭据）在网关进程：modbus 协议库不进化内核，网关可独立部署/升级；
- **逻辑面**（取哪批寄存器、怎么换算、写哪张派生表）在 slot 脚本：业务逻辑住项目里（铁律 5）；
- 平台只登记 kind/端点/能力：新增一个 kind = 清单 + 端点，内核零改动（铁律 9 的本义）。
