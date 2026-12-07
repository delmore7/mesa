# 提案 relay —— Cloudflare Worker 版

与 `scripts/proposal-relay.mjs`（Node 版）**同一套协议**：同样的信封、同样的验签字节、同样的
`/v1/*` 路由与错误码。差别只在运行环境：

| 项 | Node 版 | Worker 版 |
| --- | --- | --- |
| 运行时 | `node:http` | `fetch` handler |
| 验签 | `node:crypto` Ed25519 | **WebCrypto Ed25519**（同一算法/同一字节） |
| 存储 | JSON 文件 | **KV**（索引、nonce、配额；不存正文） |
| 入口 | `--port` / `--base` | `wrangler.toml` / `BASE_PATH` |

canonical 串与信封校验**复用** `packages/core/src/proposal/envelope.ts`（不复制第二套排序规则）。

## 本仓是唯一源（2026-12-07 起）

这份代码从归档仓 `modu/cloudflare/proposal-relay/` 迁入基础包，之后**以本仓为准**，归档仓只读。
迁入时只做了三处非行为性改动：

- `Uint8Array<ArrayBuffer>` 标注（TS 5.7 起 `Uint8Array<ArrayBufferLike>` 不再能直接传给 WebCrypto）；
- 两处 `publishIfNeeded` 调用加 `repo` 守卫（webhook 的 `repository.full_name` 可缺，缺时不该拼出
  `undefined/issues/n`）；
- 新增 `tsconfig.json`，把 worker 纳入类型检查（`npm run verify:proposal-worker` 先 tsc 再跑行为门禁）。

契约对照（2026-12-07 实测，生产 `license.sombo.top/proposals`）：

| 请求 | 生产 | 本仓 worker |
| --- | --- | --- |
| `GET /v1/health` | 200 `runtime=cloudflare-worker` `github.ready=true` | 同（`ready` 取决于凭据） |
| `GET /v1/proposals/gp-…` 未知 | 404 `PROPOSAL_NOT_FOUND` | 同 |
| `POST /v1/proposals` 空信封 | 400 `ENVELOPE_INVALID`（5 条错误逐字一致） | 同 |
| `GET /v1/quota?keyId=…` | 200 `used/limit/remaining` | 同 |

## 部署

> **注意**：`wrangler.toml` 里的 KV `id` 就是线上 `mesa-proposal-relay` 正在用的那个命名空间。
> 从这里重新部署会覆盖生产配置与路由，也会共用同一份索引；改配置前先确认，别在本地误 deploy。

```bash
cd cloudflare/proposal-relay

# 1) KV：把返回的 id 填进 wrangler.toml
npx wrangler kv namespace create PROPOSAL_KV

# 2) 密钥（GitHub App 三件套）
npx wrangler secret put GH_APP_ID
npx wrangler secret put GH_PRIVATE_KEY          # 整个 PEM，含换行
npx wrangler secret put GH_INSTALLATION_ID
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put BIND_SECRET
# 可选：
npx wrangler secret put LICENSE_PUBKEY          # base64 32B 原始 Ed25519 公钥（License 归因）

# 3) 部署
npx wrangler deploy

# 4) 冒烟
curl https://license.sombo.top/proposals/v1/health
```

路由在 `wrangler.toml` 里默认注释掉；确认域名后取消注释再 deploy。
**`BASE_PATH` 必须与路由前缀一致**（都写 `/proposals`）。

## 本地验证（不需要 CF 账号）

```bash
npx wrangler dev cloudflare/proposal-relay/wrangler.toml --local
curl http://127.0.0.1:8787/proposals/v1/health
```

仓库门禁不依赖 wrangler：`npm run verify:proposal-worker` 在 Node 里直接跑同一个 Worker handler
（内存 KV + mock GitHub），覆盖验签/重放/幂等/聚合/脱敏/webhook/前缀/license，**13 项全绿**。

## 已知上限（刻意取舍）

| 项 | 上限 | 何时升级 |
| --- | --- | --- |
| 配额/去重 | KV 是「先读后写」，并发下可能短暂超出 | 要严格配额 → Durable Object 单键计数器 |
| nonce 去重 | TTL 24h；过期重放由 ±24h 时间窗兜底 | 同上 |
| 标签缓存 | 每 isolate 内存缓存 | 多 isolate 会重复补建（422 幂等，无害） |
| 检索 | 只有 `proposal:<id>` 与 `issue:<repo>#<n>` 两个键 | 需要列表/报表 → D1 |
| 正文 | **不落 KV**（只进 GitHub issue） | — |

## 与 Node 版的一致性

`verify:proposal-worker` 用的签名信封由 `modu-server/src/proposalSign.ts` 生成（与 CLI 同一份实现），
worker 用 WebCrypto 验；只要两边 canonical/签名规则不一致，这个门禁会先红——比部署到 CF 后才发现便宜得多。
