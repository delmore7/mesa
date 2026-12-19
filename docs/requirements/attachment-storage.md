# 对象存储接入（Silo 为默认部署形态 · 提案 · 2026-11-16）

> 背景：`examples/lab-compliance`（化验模块）的模型里写着「★ 对象存储附件 id」，
> 需要确认 modu 到底接没接对象存储、以及 **Silo（[pgsty/silo](https://github.com/pgsty/silo)，S3 兼容的 MinIO fork）
> 是否作为默认接入实现**。

## 1. 确认结果（先给结论）

| 问题 | 答案 |
|---|---|
| 现在接没接对象存储？ | **没有。** 全仓 `grep minio\|@aws-sdk\|putObject\|S3Client` 为空；`modu-server/src/attachments.ts:57` 只有本地目录 |
| lab-compliance 的「对象存储附件 id」是什么？ | **词汇先行、实现本地**：`Upload mode:server` 走 `/api/attachments`，文件落 `<项目>/.modu/attachments/`，元数据落 `modu_attachment` 表。注释描述的是目标形态，不是现状 |
| Silo 能作为默认实现吗？ | **能，而且是最合适的默认**：Silo 说 S3 协议，modu 只要认 S3 协议，就不绑定 Silo 品牌（MinIO/OSS/COS/S3 都能换）。**代码里不出现 "silo" 字样**，只在部署文档里作为推荐镜像 |

## 2. 现状（证据）

| 项 | 现状 | 位置 |
|---|---|---|
| 存储位置 | `<项目>/.modu/attachments/` 本地目录 | `modu-server/src/attachments.ts:57` |
| 元数据 | `modu_attachment` 表（id/filename/mime/size/…） | 同上 `:66` |
| 大小上限 | `MODU_ATTACHMENT_MAX_MB`，缺省 10 | 同上 `:48-52` |
| 下载 | `GET /api/attachments/:id`，`Content-Disposition: attachment` | 同上 `:11` |
| 上传 | `POST /api/attachments`（`Upload mode:server`） | 同上 |
| 对象存储 SDK | **无** | `grep` 为空 |

## 3. 契约方案

### 3.1 存储驱动（两档，默认不变）

```
MODU_ATTACH_DRIVER=local   # 默认：零依赖起站不变，单机/试用/离线
MODU_ATTACH_DRIVER=s3      # 生产：S3 协议（Silo / MinIO / OSS / COS / AWS S3）
```

**为什么不全改成 S3**：`modu` 的卖点是「零依赖起站」（单文件二进制 + PGlite）。
把 S3 设成唯一实现，等于给所有本地开发和小客户强加一个对象存储服务。默认 `local`，S3 是生产选项——
与 `MODU_PG_DSN` 的处理方式完全同构（有就用真库，没有就用 PGlite）。

### 3.2 S3 配置（凭据只进环境变量）

```
MODU_S3_ENDPOINT=http://127.0.0.1:9000
MODU_S3_BUCKET=modu-attachments
MODU_S3_REGION=us-east-1
MODU_S3_ACCESS_KEY_REF=MODU_S3_ACCESS_KEY     # 只存「引用名」，值从环境进
MODU_S3_SECRET_KEY_REF=MODU_S3_SECRET_KEY
MODU_S3_FORCE_PATH_STYLE=true                 # 已忽略：实现恒为 path-style（AWS 原生 S3 不可用）
MODU_S3_PREFIX=                               # 可选：共享 bucket 时的公共前缀（自动补 projectId）
```

纪律：**配置里只出现引用名，值只从环境进**（与 `apiKeyRef` 同一套纪律，见
[external-adapter-contract.md](external-adapter-contract.md) §1.5）。

`MODU_S3_PREFIX` 是**进程级** env（`MODU_APPS_FILE` 单进程多应用共享一份），所以项目段由代码补：
key 一律落 `{MODU_S3_PREFIX}{projectId}/…`，`projectId` 取 `.modu/project.json` 的 `id`。
已手写到项目 id 的前缀不重复拼（`lab/` 不会变成 `lab/lab/`），尾斜杠自动补。

### 3.3 对象 key 与元数据

- key：`{MODU_S3_PREFIX}{projectId}/{yyyy}/{mm}/{uuid}-{filename}`（按项目隔离，便于生命周期策略）
- `modu_attachment` 增加两列：
  - `storage`：`local` | `s3`（默认 `local`；**只记录来源，不参与读取路由**）
  - `key`：对象键（两种驱动都是 `yyyy/mm/…`，前缀在驱动内拼）
- 读取按当前驱动取对象；自动补 projectId 之前的对象留在旧前缀，`get` 404 时**回退旧前缀一次**
  （删除时两处都清），所以升级不需要停机搬对象。
- 隐患（未做）：切驱动后老的 **local** 文件不会自动搬进桶（📋 `modu attachments migrate`，规划中）；
  手工搬运按同一 key 布局 `mc cp --recursive .modu/attachments/ <bucket>/<prefix><projectId>/` 即可恢复可读。

### 3.4 读写语义

| 动作 | 行为 |
|---|---|
| 写 | PUT 对象 → 成功后落元数据；**任一步失败 fail-closed**（绝不回落本地） |
| 读 | 默认**服务端代理流**：`GET /api/attachments/:id` → 服务端取对象转流。**不把签名 URL 发给前端**（避免跨域、避免 URL 泄露） |
| 大文件（可选） | `MODU_ATTACH_URL_TTL=300` 开启签名直连；默认关闭 |
| 删除 | 先删对象、再删元数据；对象删失败留孤儿 + 日志，由定时清理（不阻塞业务） |
| health | `/health` 的 `attachments: {driver, ready, detail, error?, checkedAt?}`：s3 驱动 HEAD 一个专用对象（`{prefix}.modu-health`）判断桶与凭据——**404 = 通**、401/403 = 凭据/权限问题、网络错/超时 = 不可达。结果缓存 60s，由健康检查轮询驱动刷新（不挂定时器）；`local` 驱动恒 `ready: true`。不用 HEAD bucket 是因为那需要 `s3:ListBucket`，会让最小权限账号被误报 |

### 3.5 不变的部分

- 鉴权：沿用附件端点现有权限（IAM + 铁律 2），bucket **必须私有**。
- 大小/类型校验：沿用 `MODU_ATTACHMENT_MAX_MB` 与现有 mime 白名单，在服务端做（与驱动无关）。

## 4. Silo 作为默认部署形态

modu 只认 S3 协议；**Silo 是推荐镜像**（社区维护的 MinIO 分支，协议与数据格式不变，~1–2 月一个版本）。

```yaml
# examples/docker-compose.yml 追加
  silo:
    image: docker.io/pgsty/silo:RELEASE.2026-11-12T00-00-00Z
    command: server /data --console-address ":9001"
    environment:
      MINIO_ROOT_USER: moduadmin
      MINIO_ROOT_PASSWORD: ${SILO_ROOT_PASSWORD:?required}
    volumes: [silo-data:/data]
    ports: ["127.0.0.1:9000:9000", "127.0.0.1:9001:9001"]   # 控制台只绑回环
```

初始化桶（一次性）：

```bash
docker exec silo mcli alias set local http://127.0.0.1:9000 moduadmin "$SILO_ROOT_PASSWORD"
docker exec silo mcli mb --ignore-existing local/modu-attachments
```

app 侧只加 4 个 env（driver + endpoint + bucket + 凭据引用）。

**为什么选它而不是 AWS S3 / OSS**：私有化交付场景下，客户内网要一个能自己运维的 S3；Silo 是单二进制、
镜像小、有控制台、AGPL 且明确承诺「协议与你已有的数据不变」，还能从 MinIO 平滑接管。

## 5. 本地 → S3 迁移

```bash
modu attachments migrate --project . --to s3 [--dry-run] [--json]   # 📋 规划中
```

- 按 `storage=local` 逐行读文件 → PUT → 更新该行 `storage=s3` 与 `key`
- **可重入**：已迁移的行跳过；单行失败不中断，最后汇总失败清单
- 回滚：`--to local` 反向搬（对象 → local 目录）
- 迁移期间读写都按行上的 `storage` 走，业务不中断

## 6. 与备份的关系（必须写进部署文档）

- `modu backup` 只备份**数据库**（PGlite dump / DSN）。
- **对象存储要独立备份**：Silo 自带版本/复制/生命周期；客户侧要么配 `mcli mirror`，要么做桶级快照。
- 文档里明确一句：**「库备份 ≠ 附件备份」**，否则恢复后元数据在、文件没了。

## 7. 不做什么

| 不做 | 理由 |
|---|---|
| 不内嵌 S3 服务端 | 把 Silo 塞进单文件二进制会毁掉「零依赖起站」；对象存储是部署形态，不是内核职责 |
| 不支持多云同步 | 那是客户的对象存储网关该做的事 |
| 不做前端直传（预签名直传） | 绕过服务端校验（大小/类型/权限）；先用代理流，大文件再评估 |
| 不做驱动 SPI（项目自带驱动） | 与 [project-extension-contract.md](project-extension-contract.md) 的 T3 边界一致：新增存储协议由平台加 |

## 8. 落地清单

| 文件 | 改动 | 估行 |
|---|---|---|
| `modu-server/src/attachmentStore.ts` ✅ 2026-11-16 | `AttachmentStore` 接口 + `localStore` / `s3Store`（手写 SigV4，四个动词）；`MODU_ATTACH_DRIVER` 选择；凭据只认 `_REF` 引用 | ~190 |
| `modu-server/src/attachmentStore.ts` ✅ 2026-11-20 | 前缀自动补 projectId（不双拼/补尾斜杠）+ 旧前缀读回退；`describe()` 改**真探测**（HEAD 专用对象，60s 缓存），不再恒 `ready:true` | ~60 |
| `scripts/verify-attach-s3.mjs` ✅ 2026-11-20 | 零外网门禁 `verify:attach-s3`：本机 S3 桩验路径/签名头/旧前缀回退/健康探测三态/fail-closed | 新文件 |
| `scripts/modu-apps.mjs` ✅ 2026-11-20 | 清单 `serve.env` 与顶层 `env` 合并（此前 `serve.env` 被静默忽略）；`serve` 未知键与非字符串 env 值拒绝 | ~15 |
| `modu-server/src/main.ts` | 按 `MODU_ATTACH_DRIVER` 选驱动；`/health` 加 attachments 状态 | ~15 |
| 迁移命令 `modu attachments migrate`（📋 规划中） | 新 CLI 动词（**未做**：没有存量 s3 客户前不做，YAGNI） | ~90 |
| `examples/docker-compose.yml` ✅ 2026-11-16 | silo 服务（控制台绑回环）+ `silo-init` 一次性建桶 | ~25 |
| `docs/deploy.md` + `npm/cli/README.md` | 驱动与凭据引用、备份口径、Silo 推荐 | 文档 |

**为什么手写 SigV4**：只需 PUT/GET/DELETE/HEAD 四个签名请求；加 `@aws-sdk/client-s3` 会把二进制体积与
依赖面拉大一截（单文件分发对它很敏感）。若后续要分片上传/大文件，再引 SDK。

## 9. 验收

1. `MODU_ATTACH_DRIVER=local`（默认）：现有附件用例全绿，行为零变化（回归基线）。
2. `=s3` + Silo：上传 → `mcli ls local/modu-attachments` 能看到对象 → 下载字节一致 → 删除后对象消失。
3. 凭据错/桶不存在：**启动即报错或上传 fail-closed**（不允许静默写本地）；`/health.attachments.ready`
   在凭据错/不可达时为 `false` 并带 `error`（`npm run verify:attach-s3` 用桩覆盖三态）。
4. `modu attachments migrate --dry-run`（📋 规划中）列出将迁移行数；真跑后 `storage` 全部为 `s3`，旧文件可按需清理。
5. 大文件（>10MB）仍被 `MODU_ATTACHMENT_MAX_MB` 拒绝。

## 10. 在线预览（✅ 2026-12-19 落地：只读内容预览，无重型转换服务）

目标：PDF / 光栅图片 / Markdown / 纯文本 / DOCX / XLSX 在附件管理页直接查看；**只承诺内容可读，不承诺 Office 版式 1:1**。
旧版 `.doc` / `.xls`、PPT、SVG/HTML/XML 和未知二进制一律回退下载；高保真/旧格式转换是后续可选的独立服务，不进入主进程。

### 10.1 访问链

1. `POST /api/attachments/:id/preview`（多应用：`/api/app/:appId/attachments/:id/preview`）
   复用下载同一条读权限判定（`modu.attachment.read`，匿名档位 `auth:"none"` 才放行），
   按读取对象前缀的魔数 + 扩展名嗅探类型，签发 256-bit 随机票据（默认 TTL 300s，进程内 Map、重启即失效）。
   拒绝/不支持也会审计 `attachment.preview`。
2. `GET /api/preview/content`（多应用：`/api/app/:appId/preview/content`）
   票据放在 `x-modu-preview-ticket` 请求头，**不进 URL / 日志**；支持单段 `Range`，206/416 语义完整。
   每次请求用票据绑定的 actor 复核读权限（撤权在 TTL 内生效），并校验项目归属（票据不跨应用）。
3. S3/local 驱动都走流式读取（S3 发送签过名的 `Range`），PDF 由 pdf.js 以 `disableStream` + Range 按页取块，
   不再把整个对象读进内存。对象存储桶保持私有，浏览器不持 MinIO 凭据，不做长期预签名直链。

### 10.2 渲染与隔离

| 类型 | 渲染 | 边界 |
|---|---|---|
| PDF | `pdfjs-dist`（固定用已修复 advisory 的 6.x）+ worker + Canvas | 不执行 PDF 内嵌脚本；关闭 XFA；不渲染可交互注释 DOM |
| 图片 | 仅按魔数识别 png/jpeg/gif/webp/bmp | SVG 永不进入预览 |
| Markdown | `markdown-it`（`html:false`）+ `DOMPurify` 白名单清洗 | 无脚本 `sandbox=""` iframe + CSP；外链图片/字体被 CSP 拦截 |
| 纯文本 | UTF-8 解码 + HTML 转义后放入 `<pre>` | 超过 `MODU_PREVIEW_TEXT_MAX_KB`（默认 512）截断并提示下载 |
| DOCX | `docx-preview` 渲染，输出只写进 `sandbox="allow-same-origin"`（不含 allow-scripts）的 iframe | 文档内事件/脚本不能执行；CSP `default-src 'none'` 阻止外部图片/字体；解析前查 ZIP 中央目录 |
| XLSX | `read-excel-file` 在独立 Web Worker 解析，主线程只拿字符串表格 | 只展示缓存值，不算公式；最多 10 个工作表 / 每表 500 行 × 50 列 / 总计 6 万格；单元格截 2000 字符；ZIP 预检 |

新增环境变量（都有安全默认值）：`MODU_PREVIEW_TICKET_TTL_S`（30–3600，默认 300）、`MODU_PREVIEW_TEXT_MAX_KB`（16–4096，默认 512）。

### 10.3 门禁

- `npm run verify:attach-preview`：类型嗅探、Range、票据签发/跨项目/撤权/过期、拒绝兜底、local/S3 Range 流式读取。
- `npm run verify:attach-preview-browser`（先构建 workbench）：真实 `serve` + Chromium 跑通 PDF Markdown 图片 文本 DOCX XLSX 与 415 回退，
  并断言 PDF 请求带 Range、票据不在 URL、Markdown 脚本未执行/外链图片被 CSP 拦截、DOCX iframe 无 allow-scripts。

**明确不做**：OnlyOffice/Collabora、主进程内 LibreOffice、浏览器直连 MinIO、文档内远程资源拉取、在线编辑。
