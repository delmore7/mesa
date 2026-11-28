# bi-readonly · BI 只读看板（案例）

modu 平台的**第三梯队案例 3**（与 **G 卡主张 3「截断可见性」合流交付**）：`auth: none` 档（免登录看板）× 外部只读数据源（PostgREST，readOnly 锁死）× **截断结果不允许当全量呈现**。

manifest `readOnly: true` 是第二道锁——项目内没有可写命令、没有自有业务表（`resources.include` 为空）。

## 案例在测什么

| 平台能力 | 本案例的用法 |
|---|---|
| 外部只读数据源（铁律 2 保护对象） | `bi-external`（kind postgrest，readOnly true，凭据只存引用名 `authRef: MODU_BI_TOKEN`）；provider / fetch / introspection 三层拦截在位——非 GET 出网请求在 fetch 前抛 `ReadOnlyViolationError` |
| 服务端聚合（任务 G） | DataStat 的 count/sum 全部下推（`select=列(函数)`），客户端 reduce 求和已删；**外部通道不支持服务端聚合时把边界说出口**（`statFailureText`），绝不折叠成 0 |
| **截断可见性（G 主张 3，R2 关闭项）** | `resource.list` 的 `totalInto` → `$state` → DataTable `total` 绑定：总数已知且大于已显示行数时表格底部出「共 T 行，按当前页显示前 N 行（截断，不是全量）」脚注；总数未知但顶满页长同样出脚注（未知 ≠ 全量）。文案本体是纯函数 `truncationNotice`（`packages/core/src/spec/materials/notice.ts`），由 `verify:agg` §9 G3 段在 Node 下断言 |
| auth none 档（v2.5） | features 不含 `system`（系统管理绝不匿名可达）——`validateManifest` 静态一致性守护；部署形态必须是本机回环，绝不反代暴露 |

## 三层测试（`npm run verify:dsl` 全案例扫描的一员）

- ④ 页面：`bi-board`（into/totalInto 双通道落状态 + 外部资源只发 GET）/ `bi-detail`（DataList 自取数，读克制）
- 脚注文案与契约：`verify:agg` §9 G3-1..6（纯函数 + DataTable 契约带 total）

## 运行

```bash
npm run apps -- add --app bi-readonly --dir <仓库>/examples/bi-readonly --hub-port 3307 --serve-port 5192
npm run apps -- start --only bi-readonly
```

`baseUrl` 是占位地址（`bi.example.invalid`）——部署时换成客户 PostgREST/BI 网关地址。测试用 mock provider（resource 维度播种），真实上游的 Content-Range 总数大于页长时「按当前页」脚注出现——这一层是部署态行为，UI 渲染本身归按需门禁 `verify:datastat:browser`（真实 chromium）。

## 已知边界（如实登记）

1. **脚注的浏览器级实测**在 `verify:datastat:browser`（按需跑，不进 verify:all）——本案例的门禁层断言到「total 管道不断 + 文案函数语义正确」为止。
2. **外部通道的聚合边界**：集团网关若不支持 `select=列(函数)` 下推，指标卡显示「不支持服务端聚合」而不是错误的 0——这是 F/G 卡的既有语义，本案例把它摆进真实业务形状。
3. **auth none 的部署纪律**：免登录档位只改变「谁能打开页面」，不放松任何数据访问通道的读写策略——三层只读拦截先于档位生效。

## 延伸阅读

- [business.md](business.md) —— 业务向说明：这个案例业务上是什么、谁在用、流程怎么走
- [modu-directory.md](modu-directory.md) —— `.modu` 目录逐文件拆解：清单/数据源/页面/测试各讲什么、为什么这么写
