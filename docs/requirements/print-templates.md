# 打印 / 报表模板方案（替代 Word 模板 · 提案 · 2026-11-16）

> 背景：M3 原方案照 NocoBase 的「Word/Excel/PPT 模板 + LibreOffice 转 PDF」。
> 那个方案要客户机上装 LibreOffice、要管字体、模板还得用 Word 编辑——对我们「单文件二进制 + 零依赖起站」
> 是硬伤。用户提出「类似 EasyExcel 的报表排版模板」。本文比较几条路，给出推荐与契约。

## 1. 先把需求拆开（这是选型的前提）

「打印模板」其实是两类东西，混在一起选型必然选错：

| 类型 | 长什么样 | 典型 | 真正需要的能力 |
|---|---|---|---|
| **A. 分页文档** | 发票、合同、检验报告：页眉页脚、段落、表格跨页、图片、条形码 | 报价单、检测报告 | 分页、表格跨页、中文字体、精确排版 |
| **B. 表格清单** | 对账单、出入库明细：一行行数据 + 合计 | 月度对账、库存清单 | 列宽、合并单元格、合计行、套打 |

EasyExcel 属于 **B**：它是「Java 写 xlsx」的库，擅长数据 → Excel，不擅长「任意版式」。

## 2. 候选对比

| 方案 | 依赖 | 中文字体 | 版式灵活度 | 部署 | 对单文件二进制的影响 |
|---|---|---|---|---|---|
| **① Word/PPT 模板 + LibreOffice**（NocoBase 做法） | LibreOffice（几百 MB） | 系统字体 | ✅ 最高（客户自己排） | 要装 LibreOffice | ❌ 不能内置，必须外部 |
| **② HTML/CSS 模板 + 无头浏览器转 PDF** | 一个渲染服务（Gotenberg / Chrome） | 系统字体，无需内置 | ✅ 高（CSS 分页、`@page`、flex/grid） | 外部容器 | ✅ 零影响（纯 HTTP 调用） |
| **③ pdfmake / pdfkit（进程内）** | npm 包（1–3MB）+ **CJK 字体**（5–20MB，或子集 2–4MB） | 必须自带 | ⚠️ 中（docDefinition：表格/分栏/页眉脚，复杂版式要手写坐标） | 内置 | ⚠️ 显著变大，且要维护字体子集 |
| **④ @react-pdf/renderer（进程内）** | React + 字体 | 必须自带 | ⚠️ 中（flex 子集，非完整 CSS） | 内置 | ⚠️ 同上 |
| **⑤ exceljs / EasyExcel 式（进程内）** | npm 包（~2MB，无字体） | 不需要（Excel 客户端渲染） | ⚠️ 只适合 B 类（网格） | 内置 | ✅ 小 |
| **⑥ 浏览器打印 / 导出 HTML** | 无（用用户浏览器） | 不需要 | ✅ 高（CSS） | 零 | ✅ 零 |

## 3. 决策（2026-11-16 用户拍板：选 A 类）

**A 类（分页文档）→ 方案②：HTML/CSS 模板 + 外部无头渲染服务。**
B 类（表格清单）先不排期，等出现「必须 Excel 套打」的真实需求再做（用 exceljs 或 JSON 列定义）。
下面保留当时的推荐理由，便于回看。

理由：

1. **版式可调节** = 直接用 CSS（`@page` 管页边距、`thead` 重复、`break-inside: avoid` 管表格不撕裂）；
   这比 Word 模板更可控，也比 pdfmake 的对象模型直观。
2. **中文字体不进二进制**：字体在渲染服务里（Gotenberg 镜像自带 Noto CJK），符合「零依赖起站」。
3. **进程外 = T2**，符合扩展契约：modu 只出 HTML + 收 PDF，不引 PDF 引擎。
4. 模板是**纯文本**（`.modu/templates/*.html` + 一段 CSS），可 diff、可评审、可让 AI 生成——
   与「一切皆 spec」同构；Word 二进制模板做不到这点。

**B 类（表格清单）→ 方案⑤ 或复用现有导出。**

- 只要「数据导出成 Excel」：用 `exceljs` 在 `print.render` 里原地生成（无字体、~2MB），或先复用
  `ExportButton`（现有 CSV）。
- 要「模板化套打」（定义列宽/合并/合计行）：把模板写成 JSON（列定义），exceljs 消费它——
  这就是 EasyExcel 的等价物，但模板仍是可 diff 的 JSON。

**不做**：①（LibreOffice 太重）、③④（字体进二进制违背零依赖，且版式模型比 CSS 差）。

## 4. 契约（若采纳）

### 4.1 模板文件

```text
.modu/templates/invoice.html      # 版式（HTML + 内联 CSS 或 <link> 同目录 css）
.modu/templates/invoice.json      # 清单：名称、类型、纸张、数据来源、字段说明
```

```json
{ "id": "invoice", "title": "报价单", "kind": "pdf",
  "page": { "size": "A4", "margin": "16mm" },
  "data": { "from": "command", "command": "quote.detail" },
  "fields": ["customer", "items", "total"] }
```

### 4.2 占位符（只这一套，够用且好校验）

| 语法 | 含义 |
|---|---|
| `{{path.to.value}}` | 取数据（点路径；缺失渲染成空，不报错） |
| `{{#each items}} … {{/each}}` | 循环（`{{this.x}}` 或 `{{x}}` 取当前项） |
| `{{#if cond}} … {{/if}}` | 条件（真值判断，不做表达式运算） |
| `{{| date }}` 之类格式化 | **不做**：格式在渲染前的数据准备里完成（值一律先备好） |

**为什么不做成模板语言**：模板里出现表达式 = 第二套 DSL，校验、权限、AI 生成边界全要重来。
取数交给命令，模板只管摆位置。

### 4.3 命令与渲染服务

```json
{ "id": "print.render", "permission": "print.render", "idempotentBy": ["templateId", "ref"],
  "slots": { "beforeLoad": [{ "from": "modu_app.invoices", "by": { "id": "$input.id" }, "into": "entity" }] },
  "persist": [{ "kind": "insert", "resource": "modu_app.attachment", "values": { "filename": "$input.templateId.pdf" } }] }
```

渲染服务契约（与 [external-adapter-contract.md](external-adapter-contract.md) 同风格）：

```
POST /render   { html, css?, page:{size,margin}, meta:{ templateId, ref } }
→ 200 application/pdf（或 202 + 任务 id，大文档异步）
```

服务实现二选一：Gotenberg（现成镜像）、或自建 `puppeteer-core` + 本机 Chrome。

### 4.4 安全

- 模板与 `commands.json` 同属**项目作者权限**：进 git、走评审；不接受第三方模板。
- HTML 由 modu 服务端渲染（占位符替换在服务端完成），**不把模板和数据交给浏览器**。
- 渲染服务只在内网/回环，不暴露公网；输出 PDF 落附件（走 IAM 与审计）。

## 5. 验收

1. 报价单：`print.render` → 渲染服务 → PDF → 落附件 → 页面下载，页眉页脚与分页正确
2. 20 行明细跨页：表头在第二页重复（`thead` + `@page`）
3. 中文字体正常（渲染服务自带 Noto CJK），modu 二进制**体积不变**
4. 模板缺失/字段缺失：前者 `TEMPLATE_NOT_FOUND`，后者渲染成空（不报错）
5. 同一 `ref` 重复调用返回同一附件（幂等键）

## 6. 与 NocoBase 的差异（为什么不做 Word 模板）

| | NocoBase | 本方案 |
|---|---|---|
| 模板编辑 | Word/WPS/Excel | HTML/CSS（或 JSON 列定义） |
| 转 PDF | LibreOffice | 外部无头渲染服务 |
| 中文字体 | 系统字体 | 渲染服务镜像自带 |
| 模板可 diff | ❌ 二进制 | ✅ 纯文本 |
| 客户学习成本 | 会用 Word 就行 | 会写 CSS 才行（或有现成模板可改） |

**代价要说清**：Word 模板对非技术实施更友好，HTML 模板对工程师更友好。
如果客户是「实施人员用 Word 调版式」，这条路会顶到人；若客户是「我们自己的工程/实施团队」，
HTML 明显更好（可版本化、可生成、可评审）。
