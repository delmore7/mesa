# License 验签服务：签发、吊销与时间锚

**状态**：M1 ✅（2026-12-05，`verify:license-strict` 26 项）、**M2 ✅（2026-12-05，pro 侧签发/吊销/轮换 + Cloudflare Worker + 构建期固化地址 + 启动同步；pro 仓 `scripts/verify-license-sync.mjs` 13 项、`scripts/verify-launcher-sync.mjs` 5 项、`verify:npm` 25 项全绿）**。M3 后置。
关联：[license-install.md](license-install.md)（安装位与 `.mlic`，已实现 0.4.3）、[open-core-split.md](open-core-split.md)（签发归 pro、验签归 base 的既定边界）。

## 为什么需要这层

安装位（0.4.3）解决了「装一次」，但审一圈现有代码，有三个真实的洞，全部落在「客户端机器上的判定」：

| 洞 | 现状证据 | 后果 |
|---|---|---|
| 公钥可换 | `licenseCli.ts:7` 优先级 `--public-key` / env > 安装位；全仓无内置公钥常量 | 自签一张换进安装位，一分钟绕过整套 Ed25519 |
| 时钟即权威 | `licenseCli.ts:116/198/248`、`main.ts:217` 四处 `new Date()`，`verify.ts:101` 用它判过期 | 拨回本机时钟，过期 license 复活 |
| 吊销无位置 | 无吊销清单、无同步通道 | 发出去的 license 收不回 |

这层服务要堵的就是这三个。它**不做**「强制在线验签」：云端 fail-closed 等于一次网络故障全体客户停摆，且企业客户内网/离线场景真实存在。设计成「本地验签完备 + 吊销异步收敛」。

## 总形态

```
签发机（pro 仓，私钥唯一所在地，0600）
  scripts/issue-license.mjs ──签──> .mlic ──手工交付──> 客户
  scripts/revoke-license.mjs ──重签吊销清单──> wrangler kv put
  scripts/rotate-key.mjs ──签换钥凭证（旧钥签新钥）──> wrangler kv put
                                                    │
  services/license-worker/（Cloudflare Worker，零密钥，纯透出）│
    GET /v1/revocations → KV 里的静态签名清单 <────────┘
    GET /v1/status      → { serverTime, listVersion }
                                                    │
客户机器（一个进程内完成，pro 固化 URL）            │
  pro launcher（编译期内置服务地址）                │
    └─ MODU_LICENSE_SYNC_URL 注入 ─> base `modu license sync`
         └─ 验证清单签名（内置发行公钥）→ 落安装位 revocation.json
  base 验签（唯一 verifier，现状保持）
    verify = 签名(Ed25519) ∧ 有效期(max(本机时钟, lastSeen)) ∧ ¬吊销(serial ∈ 清单)
```

三个刻意的形状：

1. **Worker 零密钥**。吊销清单在签发机本地签好，整份写进 KV；Worker 只读 KV 加一个动态 serverTime。私钥永不上云，Cloudflare 纯粹是透出层，被攻破也拿不到伪造能力（没有私钥就签不出能过验的清单）。
2. **base 源码不含服务地址**。base 是 Apache 仓，不该带商业运营资产；URL 由 pro 编译期固化、运行时以 env 注入 base 子进程。base 保持「验证逻辑通用、数据源可插」。
3. **pro 委托 base 验签的现状不变**（`spawnSync` base `license verify --json`）。服务化改的只是吊销与时钟的**数据源**，不是验签的**位置**。

## 一、信任根：公钥内置（M1）

现状：公钥全部来自外部输入（flag / env / 安装位），没有编译期常量，这是自签绕过的根。

改法：`packages/contracts/src/license/verify.ts` 增加可注入的发行公钥常量：

- 源码缺省为**空**（社区自构建行为不变：走 env / 安装位 / flag）。
- 商业发行构建（base 的 `build.binary` / `build:npm`，pro 的组合构建）以构建参数注入真实发行公钥 base64。
- **发行版一旦内置，公钥优先级翻转为最高**：flag / env / 安装位公钥一律忽略并打一行 stderr 警告。这是「锁公钥」的完整语义：客户机器上的任何文件与环境变量都不再能换钥匙。

轮换：**方案 B（轮换凭证），已拍板（2026-12-05），M1 落地**，详见 §1.1。

Pro 侧不另写判定：`modu-server/src/api.ts` 暴露 `loadLicense` 与 `runLicenseSync`（`licenseApi.ts`，
与 CLI 同一份 `resolveKeyset` / `evaluateInstalled`），Pro 启动器在同一进程里调用——
锁公钥、时间锚、吊销三件事只存在一份实现（跨仓契约由 pro 的 `scripts/verify-license-sync.mjs` 守）。

### 1.1 公钥轮换：轮换凭证（已拍板 B）

换钥不发版。发行商用**发行主钥（primary，即编译期内置的那把）**签一份换钥凭证，推上 KV，客户下次 `sync` 无感换钥。多轮轮换时每张凭证都由主钥签（验签侧只认主钥单把，见 trust.ts 文件头纪律 2）；主钥永不真废——它泄露只能发版兜底，与 Cloudflare 账户沦陷同属天花板。

凭证格式（`mesa-key-rotation/1`，独立于吊销清单的签名文档）：

```json
{
  "schema": "mesa-key-rotation/1",
  "newPublicKey": "base64(32 字节 Ed25519 raw key)",
  "effectiveAt": "2027-01-01T00:00:00.000Z",
  "retireAt": "2027-04-01T00:00:00.000Z",
  "comment": "2026 年度例行轮换",
  "sig": "base64(Ed25519，当前在役私钥签)"
}
```

验签语义与安全边界（四条，缺一条整个方案失效）：

1. **多钥集合**：验签钥集 = 内置发行公钥 ∪ 安装位 `rotation.json` 里的 overlay 公钥。license 与吊销清单对该集合依次尝试，任何一把过即过。任何一把在役钥匙都能签出有效 license，所以 `retireAt` 到点必须真的从集合里剔除。
2. **旧钥逻辑退役**：`effectiveNow > retireAt` 后，代码把旧内置钥从集合剔除（钥仍物理在二进制里，但不再参与验签）。拨表推迟 `retireAt` 被 `lastSeenAt` 锚挡住（回拨无效），两个机制自洽。
3. **凭证只认 sync 通道（KV）**，第一期不接受 `--file` 本地注入。理由：私钥泄露场景下，攻击者持有旧钥即可自签「换成攻击者公钥」的假凭证，本地注入通道会让它得逞；KV 写权在发行商手里，假凭证进不了通道。内网离线客户的轮换走发版兜底。
4. **发版兜底双通道收敛**：新版本二进制直接内置新钥；已 sync 过的老客户 overlay 与内置重合，无感。两条通道任一到达即完成轮换。

泄露场景的响应时间线：t=0 发现泄露 → 签凭证（新钥）+ 缩短 `retireAt` 推 KV → 客户在宽限期内下次 sync 换钥 → 旧钥签的一切（含攻击者的 license）在 `retireAt` 后全部失效。攻击者伪造的假凭证过不了当前在役公钥的验签，与假吊销清单同一下场。

## 二、签发（pro 侧，M2）

按 open-core-split 的边界，签发在 pro 仓，工具形态与 `dev-license.mjs` 同构但职责分离：

```
mesa-pro/scripts/issue-license.mjs --config <license.json> [--out x.mlic]
  输入：{ customer, serial, days|expiresAt, features, limits, graceDays? }
  产物：.mlic（mesa-license/1，与现有安装位兼容）+ 台账追加一行
mesa-pro/scripts/revoke-license.mjs <serial> [--reason <text>]
  产物：重签 mesa-revocation/1 清单 → wrangler kv put
```

纪律：

- **不进客户端 CLI 面**。签发代码留在 pro 仓 scripts，客户端二进制里没有签发路径，逆向素材里也不会有。
- **serial 是吊销主键**，payload schema 不升版。现有 `LicensePayload`（`verify.ts:13`）已带 `[key: string]: unknown` 与 `serial` 习惯字段，新增可选 `graceDays` 不破坏 0.4.3 的验签兼容性。
- 台账 `platform/license-ledger.json` 入 pro 仓 git：`{ serial, customer, issuedAt, expiresAt, revokedAt? }`。issue 脚本强制查重（serial 撞号直接拒），吊销操作从台账读全量集合。
- 私钥保管：签发机本地文件 0600 + 异机备份，不进 Worker、不进 CI、不进 git（`.gitignore` 钉死）。

## 三、时间锚（base，M1）

`verify.ts:48` 与三处 CLI 的 `now` 全部来自本机时钟。改法是给安装位加单调锚：

- `meta.json` 新增 `lastSeenAt`（RFC3339）。
- 验签用的有效时钟 `effectiveNow = max(本机时钟, lastSeenAt)`，实现点收敛在 contracts 的 verify 入参（CLI 侧不再各自 `new Date()`）。
- **只在验签通过时推进** `lastSeenAt`；`sync` 拿到的 `serverTime` 同样推进。
- 拨表回拨因此失效；拨表前仍可行（见威胁模型 known limitations），最后一道兜底是 license 的 `expiresAt` 自然到期 + 缩短签发周期。

安装位新增文件（`licenseStore.ts` 扩展）：

| 文件 | 内容 | 权限 |
|---|---|---|
| `revocation.json` | `{ schema, issuedAt, expiresAt, revoked: [serial], signature }`（签名清单原文） | 0644 |
| `rotation.json` | 换钥凭证原文（`mesa-key-rotation/1`，见 §1.1），只由 sync 写入 | 0644 |

## 四、吊销清单与同步（base + Cloudflare，M1/M2）

清单格式（签发机私钥签，与 license 同一把钥匙，客户端用同一把内置公钥验）：

```json
{
  "schema": "mesa-revocation/1",
  "issuedAt": "2026-12-05T12:00:00.000Z",
  "expiresAt": "2026-12-12T12:00:00.000Z",
  "revoked": ["acme-2026-001"],
  "sig": "base64(Ed25519)"
}
```

判定语义（核心决策，直接决定可用性）：

| 状态 | 行为 |
|---|---|
| 本机 serial ∈ 清单 | **硬拒**，`LICENSE_REVOKED`（吊销 fail-closed） |
| 清单缺失 / 签名坏 / 超过 `graceDays`（缺省 30）未成功同步 | **放行**，`status` 显示 `stale`（同步 fail-open） |
| license 本身过期 | 硬拒（既有行为） |

「同步 fail-open」的理由：Cloudflare 挂掉或客户内网隔离时，验签不降级；吊销的实效性下界由 license 自然寿命兜底（最坏：一台拨表 + 永久离线的机器，吊销要等到它 license 到期才生效）。对一年期企业 license 这个窗口可接受，追求更紧就把签发周期缩到季度。

同步通道与命令：

```
modu license sync [--url <url>] [--json]     # 拉吊销清单 + 换钥凭证，验签落盘，推进 lastSeenAt
modu license status                          # 扩展：lastSeenAt / 清单新鲜度 / 吊销命中 / 当前钥集
modu license verify|show                     # 扩展 reason：LICENSE_REVOKED；effectiveNow 收敛；多钥集合验签
```

- base 读 URL 的优先级：`--url` > `MODU_LICENSE_SYNC_URL`（pro 注入）> 无（sync 报「无服务地址」，验签不受影响，纯本地）。
- 时机：M2 只做**启动时一次**（pro launcher 在验签前 spawn `modu license sync --json`，失败静默降级）+ 手动命令。serve 常驻进程内的定时刷新（如每 24h）归 M3，第一期 known limitation：吊销最长要在下次重启/手动 sync 后生效。

## 五、Cloudflare Worker（pro 仓，M2）

`mesa-pro/services/license-worker/`，Workers + KV，零后端：

| 端点 | 返回 | 实现 |
|---|---|---|
| `GET /v1/revocations` | 签名清单原文（`Content-Type: application/json`） | `env.LICENSE_KV.get("revocation-list")`，静态 |
| `GET /v1/rotation` | 换钥凭证原文（`mesa-key-rotation/1`） | `env.LICENSE_KV.get("key-rotation")`，静态；无轮换时 404 |
| `GET /v1/status` | `{ ok: true, serverTime, listVersion }` | 动态时间 + KV 元信息 |

- 部署：`wrangler deploy`；清单更新：`revoke-license.mjs` 重签后 `wrangler kv key put`。Worker 代码不含任何密钥。
- 域名：建议自有域 + Workers Route（如 `license.<域名>`）而不是 `*.workers.dev`，理由是企业客户的网络白名单与邮件里的正式感；这条需要拍板。

## 六、服务地址固化（pro，M2）

- pro 的 `build-npm.mjs` 从构建环境 `MESA_LICENSE_SYNC_URL` 读地址，注入二进制常量（缺省值 = 正式域名）。
- launcher 启动时把它写进 `MODU_LICENSE_SYNC_URL` 传给 base 子进程；同时保留用户显式 env 覆盖（打 stderr 警告「非官方验签服务」），服务内网/私有部署客户。
- **env 覆盖不是洞**：把 sync 指向假服务器毫无收益，假清单过不了内置公钥的签名验证，客户端只会当作同步失败走宽限。整条链的安全性锚在清单签名上，URL 只是发现机制。TLS 由标准证书验证兜底（hosts/DNS 劫持拿不到 Cloudflare 的证书）。

## 七、威胁模型对表

改造前后的四条绕过手法（承接 2026-12-05 的分析）：

| 手法 | 改造前 | 改造后 |
|---|---|---|
| 换公钥自签 | 一分钟（换安装位两个文件） | **堵死**：发行版公钥内置且最高优先，外部输入忽略 |
| 拨系统时钟 | 有效（时钟即权威） | **回拨堵死**（lastSeenAt 锚）；前拨仅影响吊销时效，`expiresAt` 兜底 |
| 伪造服务响应 / 重放 | 不适用（无网络跳） | **堵死**：清单与凭证都是 Ed25519 签名对象，假服务器产不出有效签名 |
| 打宕验签服务 | 不适用 | **无集体宕机**：同步 fail-open，30 天宽限，本地验签完备 |
| 持泄露私钥伪造轮换凭证 | — | **堵死**：凭证只认 KV 通道（§1.1 边界 3），本地伪造过不了在役公钥验签 |
| patch 二进制 | — | 不设目标（发行形态已把成本抬到真逆向；会逆向且执意的人本不是客户） |

known limitations（写明不防，避免虚假安全感）：

- 备份整个安装位目录后拨表还原，`lastSeenAt` 跟着回退。防它需要多位置锚点，成本高收益低，不做。
- 永久离线 + 前拨时钟的机器，吊销等待 license 自然到期；换钥同样走不到（发版兜底除外）。
- Cloudflare 账户整体沦陷（连 KV 写权都丢）时所有方案失效，无差别；私钥保管纪律是第一道防线。
- 轮换凭证第一期无 `--file` 手动注入通道，内网客户轮换依赖发版兜底。

## 八、分期与验收

| 期 | 仓 | 内容 | 验收 |
|---|---|---|---|
| M1（~1.5-2d）✅ 已实现（2026-12-05） | base | 内置公钥注入与优先级翻转（**注入在 esbuild 层**：build.mjs 的 `MESA_ISSUER_PUBLIC_KEY` define，bun compile 时标识符已折叠、迟到无效）；`lastSeenAt` 时间锚（contracts 收敛）；`revocation.json` 验签与判定；轮换凭证（§1.1：多钥集合验签 + `rotation.json` overlay + 旧钥逻辑退役）；`modu license sync`（清单 + 凭证两文档）；`status`/`verify` 扩展 | `verify:license-strict` 9→26 项：九条断言全绿（发行版忽略外部公钥带警告、回拨后过期仍拒、吊销命中 `LICENSE_REVOKED`、清单过期放行 + stale 警告、社区形态不变、假凭证 overlay 不生效、retireAt 后旧钥拒/新钥过、拨回推不迟 retireAt、sync 无文件参数面），另加 sync e2e 四项（本地模拟三端点：清单落盘 + serverTime 推进锚、吊销生效、假清单不落盘、不可达 fail-open 文案）与发行版构建实测（外部假钥忽略 + dev 自签 license 拒装） |
| M2（~1d）✅ 已实现（2026-12-05） | pro | `issue-license.mjs` / `revoke-license.mjs` / `rotate-key.mjs` + `platform/license-ledger.json` 台账；Worker 零密钥（`services/license-worker/`，三端点 + 本地 harness）；`MESA_LICENSE_SYNC_URL` 构建期固化（bun define，`version --json` 回显 `syncUrl`）；launcher 对 serve/hub 启动同步（3s 超时、fail-open）；`dev-license.mjs` 写 `graceDays`；**pro 构建总是重跑 base bundle**（注入态与 env 一致，杜绝残留锁公钥） | pro 仓 `scripts/verify-license-sync.mjs` 13 项（pro 签发 → base install → Worker 供数 → base sync → `LICENSE_REVOKED`；假清单不落盘；不可达 fail-open）；`scripts/verify-launcher-sync.mjs` 5 项（serve 启动触发 sync；sync 不可达不阻断）；`verify:npm` 25 项（含 syncUrl 固化断言）；锁公钥构建实测（外部假钥忽略 + dev 自签拒装）；操作手册见 pro 仓 `docs/license-ops.md` |
| M3（后置） | 双侧 | serve 内定时刷新；在线 verify 端点；凭证 `--file` 手动通道（内网客户，需先解决私钥泄露场景的注入风险）；自助门户（D1） | 按需立项 |

## 九、明确不做

- 不做强制在线验签（fail-closed 云端 = 集体停摆）。
- 不做机器指纹 / seat 绑定（企业换机器的支持成本高于防盗收益）。
- 不做 D1 签发台账入库（量级在几十张，git 台账够）。
- 不做「防 patch 二进制」的任何加码。
- 不在 base 源码写服务 URL、不把签发代码放进任何客户端二进制。

## 十、拍板记录（全部已定，2026-12-05）

1. ~~域名~~ **已定：方案 B 便宜域名 + Custom Domain**。域名无需在 CF 购买，NS 托管到 CF（免费 plan）绑 Worker，大陆经 Anycast 多数可达，成本几十块/年。开发验证期可临时用 `*.workers.dev`（大陆 100% 屏蔽，GreatFire 实测 2026-12-05，仅自测用）；免费域名来源（is-a.dev / DigitalPlat 等）不采用。固化 URL 待域名购入后定稿。
2. ~~`graceDays`~~ **已定：缺省 30 天**（一年期 license 口径；签发周期若缩到季度，改 14 属后续调参，非协议变更）。
3. ~~公钥轮换~~ **已定：方案 B 轮换凭证，M1 落地**（§1.1，四条安全边界）。泄露响应 = 宽限期内客户下次 sync；凭证只认 KV 通道，发版兜底双通道收敛。
4. ~~`serial` 命名纪律~~ **已定：强制格式 `<customer>-<年>-<序号>`（如 `acme-2026-001`）**，`issue-license.mjs` 按此校验并查重，撞号直接拒。

> 拍板全清，M1 可开工。唯一前置外部依赖：域名购入（M2 Worker 部署时需要，不阻塞 M1 本地实现与 strict 断言）。
