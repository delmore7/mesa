# License 安装位与 .mlic 包

**状态**：✅ 已实现（2026-12-04，**0.4.3 起随 base 发布**；`modu license install|status|uninstall` + `mesa-license export`）

## 为什么要有这层

license 原本是「一个文件 + 一把公钥 + 三四个环境变量」：`MESA_LICENSE_FILE`、`MESA_LICENSE_PUBLIC_KEY(_FILE)`、
`MODU_LICENSE_PUBLIC_KEY(_FILE)`。同一件事有两条前缀、两个消费方（Pro 启动器与 base 校验器），
装一次要教四个变量，且很容易只设一半：只设 `MESA_*` 时启动器能过，而 Pro 的直跑命令报 `LICENSE_INVALID`，
看着像签名错，其实是公钥没传到 base 子进程。

安装位把这层收掉：**包是一个文件，安装是一条命令，路径的单一事实源在 base**。
装完之后 Pro 侧不传文件、不传公钥，让 base 自己从安装位取。

## 包格式 `.mlic`

单文件 JSON，UTF-8，一行一条不换行也可以：

```json
{
  "schema": "mesa-license/1",
  "license": "base64(payload).base64(signature)",
  "publicKey": "base64(32 字节 Ed25519 raw key)",
  "customer": "ACME",
  "serial": "acme-2026-001",
  "expiresAt": "2027-12-31T23:59:59.000Z",
  "limits": { "projects": 5, "plugins": ["cockpit", "pack.finance"] }
}
```

- `license` 与 `publicKey` 是**必需**字段，安装时用后者验前者；其余字段供人读与 `status` 展示，
  安装后以**验签通过的 payload** 为准重写 `meta.json`（包里的摘要与签名的内容不一致时，签名的赢）。
- 不用压缩包：这两个字段加起来不到 1KB，压缩没有收益；而 base 是单文件二进制，塞一个 zip 解析器
  等于为一个可选路径引入格式解析面。要打进交付 tar.gz 当然可以，解出来再 install 即可。
- 也接受两种兼容输入：**目录**（含 `license.txt` + `public-key.txt`）与**单个 license 文件**
  （必须同时给 `--public-key` / `--public-key-file`），给拿不到打包工具的客户兜底。

生成：Pro 侧 `mesa-license export --license <file> --public-key-file <b64 文件> [--out x.mlic]`。

## 安装位

| 平台 | 路径 |
|---|---|
| POSIX | `~/.modu/license/` |
| Windows | `%USERPROFILE%\.modu\license\` |
| 覆盖 | `MODU_LICENSE_DIR`（测试、多环境、容器挂载） |

目录内三个文件：

| 文件 | 内容 | 权限 |
|---|---|---|
| `license.txt` | license 串，一行 | 0600 |
| `public-key.txt` | 公钥 base64，一行 | 0644 |
| `meta.json` | 安装记录：`installedAt` / `source` / `customer` / `serial` / `expiresAt` / `limits` | 0644 |

`meta.json` 只作记录与排查，坏了不影响 license 生效；有效性永远以验签为准。

## 命令

```
modu license install <包> [--public-key <b64> | --public-key-file <f>] [--force] [--json]
modu license verify  [license 文件] [--public-key ...] [--now <RFC3339>] [--json]
modu license show    [license 文件] [--public-key ...] [--json]
modu license status  [--json]
modu license uninstall [--json]
```

- **install 先验签再落盘**。签名不对、已过期、形状不对一律拒绝并保留原安装位，不出现「装了一半」。
- 已装同一张（license 串完全相同）→ 幂等成功，不需要 `--force`；装另一张 → 必须 `--force`，
  否则拒绝并告知现有 customer/serial。覆盖是显式动作，避免误装把客户环境搞坏。
- `verify` / `show` 的位置参数可省。省了读安装位；公钥按
  `--public-key` > `MODU_LICENSE_PUBLIC_KEY[_FILE]` > 安装位 的顺序取。
- `status`：装了没、有效没、谁的、什么时候装的、还剩多久（`expiresAt`）；`--json` 给机器读。
- `uninstall`：删三个文件与空目录，幂等。

## 与 Pro 的接缝

Pro 侧只做一件事：**有显式文件/公钥就用，没有就不传**。

- 启动器 `src/launcher/cli.mjs` 调 `modu license verify --json` 时不带文件，公钥也不注入
  `MODU_LICENSE_PUBLIC_KEY`，让 base 回落安装位；拿到的 `features` / `limits` 照旧翻译成 entitlement claims。
- 其余命令经 `src/license/entitlements.mjs` 走同一条路：`MESA_LICENSE_FILE` 缺省时也不传路径。
  显式给了但文件不存在，仍然是硬错误（不悄悄回落，否则拼错的路径会被掩盖）。

于是「装一次」之后，`mesa-pro` / `mesa-mcp` / `mesa-datasource` 全都不需要 license 环境变量。

## 验签的唯一性

安装、校验、启动期判定用的都是 `packages/contracts/src/license/verify.ts` 这一份实现
（`verifyLicense`），Pro 与 base 都不写第二套。`mesa-license export` 只解析 payload 显示摘要，
不做签名判断：它没有验签能力，签名的对错在 install 那一步才算数。

## 验收

- `npm run verify:license-strict`（base，按需）：install 落盘 → 不带参数 verify → status →
  换一张不带 `--force` 被拒且原 license 完好 → `--force` 覆盖 → uninstall 删净。
- Pro 侧 `node --test test/launcher.test.mjs`：安装位零配置启动（不设任何 license 变量）、
  未安装时报 `LICENSE_REQUIRED` 并给出 `modu license install` 指引。

## 相关

- 签发与吊销、交付包：在 Pro 仓（本仓不含私钥与交付脚本，故不链过去）
- 版次与授权面：[edition-split.md](edition-split.md)、[editions.md](editions.md)
