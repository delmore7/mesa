# lab-compliance · 化验合规台账（案例）

把《化验管理系统原型设计稿》（27 视图 / 2026-11-11 功能独立拆分版）落成可校验、可跑、可测的 modu 项目。
**第一期**交付 人员台账 / 人员证照 / 排污许可证 / 编号规则（原子发号）；**第二期**（本期）补齐全量六模块的
**模型 + API（命令 / 规则 / 状态机 / 种子 / 测试）**：采样管理 / 检测管理 / 报告与统计 / 药剂管理 / 计量管理 /
基础配置（字典、参数），并升级为 **org 档**。UI（PageSpec 一比一还原原型）按用户口径分轮交付——本期纯后端，
现有 5 个页面保持可用。

> 只有 `modu` CLI、没有仓库的环境（开发调试、设口令、切真 PG / 存量数据迁移）见
> [CLI-ONLY.md](CLI-ONLY.md)。

业务数据全部写项目自有库 `modu_app.*`（PGlite，33 张真表），不接任何外部数据源；
附件走 modu 自有附件通道（`POST /api/attachments`，铁律 2 v2.11 ②）；命令是唯一写出口（页面 `command.invoke`，
一条 `resource.create/update` 都没有）。

## 一期能力（保持不变）

| 平台能力 | 用法 |
|---|---|
| 附件通道（自有对象存储） | `Upload mode:"server"` → `/api/attachments` → 业务表只存 id；证照/许可规则强制非空 |
| 序号管理 + 原子发号 | `lab_seq_rule`（模板可配）+ `lab_seq_counter`（`insert…on conflict do update returning` 一条 SQL）+ `lab_seq_issue`（作废只打标不释放号）；23 条命令的建单类全部走 `sequence` 步骤 |
| 版本化快照 | 排污许可证换版：旧证整行归档 `lab_permit_history`（只增不改）再更新现行证 |

## 二期新增：六模块模型 + API

| 模块 | 表 | 命令（permission 码） | 关键闸门 |
|---|---|---|---|
| 字典/基础 | `lab_dict_item` `lab_method` `lab_factor`(44 因子) `lab_limit`(18) | dict.item.create/update、factor.create/update/toggle、method.create、limit.create/update（`lab.dict.manage` `lab.factor.manage` `lab.method.manage` `lab.limit.manage`） | 因子代码是**单一事实源**（贯穿采样/检验/报表）；方法指向必填；限值 bound_type 结构化（max/min/range/nd）不解析文本 |
| 曲线/质控 | `lab_curve` `lab_qc_batch` `lab_qc_plan` `lab_qc_chart` | curve.create/supersede、qc.batch/plan/chart.create（`lab.curve.manage` `lab.qc.manage`） | 曲线过期/已替代禁引用；质控样与曲线 std_batch 同源禁绑；质控样按因子定制 |
| 采样 | `lab_sample_plan` `lab_sample_order` `lab_sample_bottle`(子表) `lab_sample_sub` `lab_sample_exc` | plan.create/update/toggle、order.create/register/handover/accept/reject/mark-overdue、sub.register/dispose、exc.resample/close（`lab.plan.manage` `lab.order.sampler` `lab.order.manage`） | 状态机 `lab-sample-flow`；建单一次发两个号（SP+YP 双 sequence）；登记采样 insertMany 落瓶 + `sum(map(bottles,.qty))` 内核聚合 + ≥1 瓶封样；拒收/超期自动生成 YC 异常单；重采必须经异常单留痕 |
| 检测 | `lab_task` `lab_outsource` `lab_env_log` | task.create/start/record/value-revise/consume/submit/approve/back/exc-disp、outsource.create/create-loose/send/record/approve/back、env.log.create（`lab.task.test` `lab.task.review` `lab.outsource.manage` `lab.outsource.review`） | 状态机 `lab-task-flow` + `lab-outsource-flow`；建任务绑定七件套受控读校验（已接收/因子在单内/曲线可用/质控样异源未过期/计划适用/限值现行/防重复）；**四类质控判定与限值判定是 compute 规则**（`lab.qc-verdict` / `lab.judge-verdict`，阈值全读数据行，请求体自报无效）；复核人 ≠ 检测人 + RCHK 五项全勾；改值 concat 版本链 |
| 报告 | `lab_report` | report.create/collect/submit/publish/reject/upload-platform/void（`lab.report.compile` `lab.report.issue`） | 状态机 `lab-report-flow`；发布三条件（授权签字人岗位 `in` posts + 资格有效 + ≠编制人）；发布后才可上传平台且回执号必填 |
| 药剂 | `lab_reagent` `lab_reagent_batch` `lab_reagent_issue` `lab_reagent_flow` `lab_reagent_check` `lab_reagent_check_row`(子表) | reagent.create/batch-in/issue/sign/void/loss/reverse、check.create/record/close（`lab.reagent.manage` `lab.reagent.issue`） | 库存记账收口在命令（`stock_qty` 账面 + `held_qty` 暂扣，可用=账面−暂扣）；四硬拦截（可用量/批次效期/发放≠领用/任务因子∈use_for）；双签扣账；冲销只增不改（等额反向 CX）；盘点开单冻结快照 → 实盘 upsert → **结转第二人确认** + `filter(diff≠0)` 分束落 盘盈/盘亏 流水 + updateMany 按 reagent_id 绝对值写回库存 |
| 计量 | `lab_equip` `lab_equip_rec` | equip.create/toggle、equip-rec.pass/fail（`lab.equip.manage`） | 合格回写有效期并恢复在用 / 不合格停用（两条命令，persist 无分支）；证书号唯一 |
| 运行件 | — | person/cert/permit **status.scan**（batch × 3，`lab.scan.run`） | `schedules.json` 每天 08:2x 扫过期硬标 + 续期恢复；today 显式传参可复现，调度回退 now() 墙钟 |

## org 档（IAM）

`iam.json`：组织树 `o-lab`（化验室）→ 一组/二组/管理组；12 个角色（super_admin + 主任/技术负责人/质量负责人/
检测人/复核人/采样员/样品管理员/试剂管理员/设备管理员/报告编制人 + 调度身份）；用户 = 原型 10 人（**id=username=工号**，
`$actor` 即工号，业务表 `*_no` 列直存）+ u-scheduler。数据范围三档都有：tenant（管理层，全厂）、own_org_subtree
（班组长/管理员）、self（检测人/采样员，属主列 `owner_id`）。**基础数据（字典/因子/方法/限值）对业务角色 tenant
可读**（全室统一口径，不随班组子树过滤）；业务表按角色 scope 过滤。运行态实测：0130（self）只见自己的 6 条任务、
0117（self）只见自己的采样单、采样员调复核命令 `403 PERMISSION_DENIED`、未认证命令 401。

口令首启用：`node scripts/seed-example-credentials.ts --project examples/lab-compliance --password modu1234`
（写 serve 自有库 `modu_auth_credential`，**永不进 iam.json**）。

## 三层测试

```bash
node modu-server/src/cli.ts check --project examples/lab-compliance   # 8 分节全绿（含 数据范围×org_id、调度）
node --no-warnings scripts/modu.mjs test examples/lab-compliance --report --json   # 45 文件 / 244 用例全绿
```

二期新增 21 个测试工件（+102 用例）：因子/限值/曲线/登记采样/采样单双发号/拒收/分装留样/重采/建任务绑定/
录结果（**四类质控判定 × 限值判定 max·range·nd 全覆盖**）/提交三前置/复核互斥/退回留痕/改值版本链/委外全链
（送样→回录→复核→任务联动）/报告发布三条件/药剂领用四硬拦截/药剂全链场景（入库→领用→双签→报损→冲销→
盘点→结转）/器具校验闭环 + 状态扫描 batch。

## 运行（org 档）

```bash
npm run apps -- add --app lab-compliance --dir <仓库>/examples/lab-compliance --hub-port 3311 --serve-port 5197
npm run apps -- start --only lab-compliance        # 首次：serve 起来会迁移 33 张表 + 铺 291 行种子
# 先停 serve（数据目录独占锁），种口令，再起：
node scripts/seed-example-credentials.ts --project examples/lab-compliance --password modu1234
# 登录：工号 + modu1234（0103 超管 / 0117 采样员 / 0130 检测人 / 0121 样品管理 / 0172 试剂管理 / 0142 复核 / 0155 主任）
```

## API 走查（真机实测，POST /api/cmd/:name，body = `{"input":{…}}`）

| 用例 | 结果 |
|---|---|
| 未认证 `POST /api/cmd/…` | `401`（org 档命令门） |
| 采样员 0117 调 `lab.task.approve` | `403 PERMISSION_DENIED`（casbin，先于任何读写） |
| 0117 建采样单（ticket 幂等） | ✓ 一次发 `SP-20261122-001` + `YP-20261122-001`；同 ticket 重放不重号 |
| 登记→交接→验收→分装→建任务→开始→录结果→提交→复核 | 全链 ✓（质控合格 45 ≤ 50 → 合格/达标落列） |
| 检测人调复核（互斥负例） | `403 PERMISSION_DENIED`（lab.task.review 未授予 r-tester） |
| 超领（可用 400 领 100000） | `DECISION_REJECTED 可用量不足（账面 − 暂扣）` |
| 读数据 self 档 | 0130 只见自己的任务；超管 0103 全量（own_org_subtree 从根组织 = 全厂） |

## 建模决策（修正原型不严谨处，用户两条口径在内）

1. **采样点 → 字典表**（用户口径「无特殊字段就作数据字典管理」）：通用 `lab_dict_item(dict_type, code, label)`
   承载 点位/方式/类型/频次/岗位/场所 等枚举，业务表存 `point_code` 不存中文。
2. **检测因子单一事实源**（用户口径「贯穿采样、检验、报表」）：`lab_factor.code` 唯一引用键；修正原型
   限值表存「COD/氨氮」简称 + LIMKEY 硬映射的双轨（限值直接引用因子代码），以及因子方法字符串与 FF- 档案脱节
   （`method_no` 必填外联）。
3. 人按工号引用 + 姓名快照列（修正原型按姓名字符串引用，重名即断）。
4. 限值结构化 `bound_type/bound_min/bound_max` + 原文列：判定是纯数值比较，不解析「≤50 / 6~9 / 不得检出」。
5. 任务测定值**列平铺**（result_value/result_blank/…），不用 json——见「引擎发现」#3 的成员链纪律。
6. 药剂库存记账收口在命令：原型「账面=Σ入库−Σ领用±Σ盘点」的求和口径落成 `stock_qty` 单列 + 流水台账
   （对账靠流水，规则读单列）；暂扣统一覆盖所有待签核领用（原型只对管制品暂扣，建模取舍）。
7. 交接落采样单字段（原型 JH- 交接单无实体）；检测批次 PC- 不建模；变更日志映射平台审计不重复建模；
   配置参数 P-01..P-07 映射平台 `modu_param`（阈值 `params.<key>` 守卫式，改配置不发版）。

## 引擎发现（本期运行态/交付态实测，全部为平台级输入）

1. **受控读 `by` 键为 undefined 会静默绑定首行** → **已修（L154 平台侧）**：by 引用缺位 fail-closed
   （runSlot 返回 STEP_REF_DANGLING 进审计），内存库 query({}) 与服务端对齐返回空集；可选加载
   统一加 `when: "input.<key> != nil"` 守卫（9 处），规则首分支的友好报错保留。
2. **persist/emit 只认固定根** → **已修（L154 平台侧）**：validate 的 persistAvailable 收编
   beforeLoad/enrich 的具名绑定（运行期 bindings 本就累积可用）——persist 直接引用
   `$seqRule.format` 这类具名绑定不再误报 STEP_REF_DANGLING。
3. **表达式成员链 ≤2 级** → **已修（L154 平台侧）**：dump_ast 对 ≥3 级链输出胶合形态
   `member(member(id:a.b).c)`（后缀无逗号粘在内层闭括号后），refs.ts 解析器已支持
   （`.` 后缀解析为非引用 suffix 节点，4+ 级循环消化；walk 只采 id: 叶子，根不变）。
   表达式成员链不再限制级数；任务结果保持列平铺（列对 SQL 对账更友好，不是被迫）。
4. **`coerce()` 把前导零数字串转成 Number**（`"0130"` → 130）：数据代理过滤/范围条件对工号式 id 永不匹配——
   本期已修 `modu-server/src/pgliteQuery.ts`（前导零整数串保持字符串），verify:runtime 215/0 全绿。
5. **同一命令不允许既声明 transition 又写状态列**（含新行初值）：`lab.exc.resample` 的「已重采」分支因此
   降为规则闸门直写（machine 留 states 枚举但不含该态——不可达状态会被 MACHINE_UNREACHABLE 拒）。
6. **幂等缓存是进程内的** → **已修（L154 平台侧）**：执行器新增可选 `idempotencyStore` 后端，
   服务端落骨架库 `modu_idempotency`（幂等键 PK + 首次结果 jsonb）：内存查不到回源、命中按重放
   返回（审计 status=replay、响应带 replay:true）；台账写失败不阻塞业务。跨实例**在途**互斥仍归
   部署形态（同 instance-lock 边界）。
7. **MBEL 无日期算术**（`duration("P30D")` EXPR_PROTOCOL_ERROR）→ **已解（配置层）**：内核 date()/now()
   返回 ns 整数且整数加法在 ns 级大数下无损（实测 date+30d−date == 86400000000000），
   `.modu/logic/functions.json` 定义 UDF `add_days_ns(ns, n)`（n 为 nil 返回 nil，守卫式）——
   四条 status.scan 的「过期 + 临期」双判定都用它（阈值 params.lab_warn_days / lab_permit_warn_days /
   lab_sub_keep_warn_days 守卫式，未配置只判过期）。UDF 名不能带点（lab.x 解析失败，实测）。
8. **self 档 × 表无 owner_id 列 = 裸 SQL 错** → **已修（L154 平台侧）**：check 新增分节
   「数据范围（self 档 × 属主列）」（G7 的 self 版，按 grant.scopeField ?? owner_id 对拍模型列），
   上线即抓到案例 4 处潜伏授权（reagent/equip/bottle/plan 的 self 读），案例侧改 tenant。

## 已知缺口（如实登记）

1. **检验单池「只汇集已复核单」由页面查询过滤承担**：服务端不逐行校验来源单状态（MBEL 无跨行循环）；
   汇集行与来源单的对账靠 `sources`/`refs` 留痕。
2. **药剂消耗逐行超领校验由页面预检**：`lab.task.consume` 只做结构性校验（清单非空）；对账靠领用流水与盘点。
3. **盘点差异行原因必填由页面预检**：`check.record` 的 diff/stock_after 由页面按冻结快照算，服务端靠流水与
   快照可复核（MBEL 无跨行循环）。
4. **管制品「累计领用 ≤ 备案批准量」未做累计求和**：单次领用有上限闸门，累计占用靠盘点与报表核对。
5. **样品×因子防重复建任务是规则闸门**（并发窗口存在）：原型同样不防（RW-0101/0118 重复）；历史重检场景
   用 `task_type=复测` 表达。
6. **临期（soon）由写入侧落列、展示层计算**：MBEL 无日期算术（引擎发现 #7），扫描 batch 只做过期硬标。
8. **药剂领用单号按服务器当日分桶**（sequence `at: "$today"`）：补录历史日期的单据号与业务日期可能不同桶
   ——与「号在事务前确定、跳号不重号」的口径一致，如需按业务日期分桶要扩 sequence 的 at 取值口径。
9. **GB/T 8170 修约（五成双）不在判定里**：判定按原始值 vs 结构化限值；修约是展示层口径（MBEL round 是四舍五入）。
10. **因子/字典删除不提供**：只允许停用（引用完整性靠不删除保证，原型删除保护的强形式）。
11. **资质驱动派工 / 留样临期盘点已做（L154）**：建任务规则拦「检测人资格过期」；留样 keep_soon/keep_expired
    由 lab.sub-status.scan（08:35 调度）维护，阈值 params.lab_sub_keep_warn_days（缺省 7 天）。
12. **计划自动建单已做（L155）**：`lab.plan.gen-mark`（00:00，batch over 启用计划，groupBy 当日台账去重 + 行级判定落台账）+ `lab.plan.gen-dispatch`（00:05，batch over 台账 filter status=待生成，**per-item SP/YP sequence** 逐行发号建单 + 回写）；业务日 = input.today（测试/手动）或 params.today（调度口径），两者缺省整批空转——调度 input 静态传不了日期（G6），运维每日 `PUT /api/params` 维护 params.today。
13. **检测批次（PC）/ 交接单（JH）/ 委托方台账 / 仪器数据采集 / 事件外联**：见对话评估，按客户需求立项。
13. **配置参数页 / 角色与权限页 / 变更日志页**：映射平台能力（PUT /api/params、系统管理页、审计），不重复建模。

## 与平台门禁的关系

`verify:dsl`（三层测试全绿 + 三档覆盖）、`verify:zcr`（N=28 全 C0）、`verify:check`（命令/菜单权限码 ↔ iam
授权交叉一致）、`verify:runtime`（数据代理/范围下推——含 coerce 修复的回归）、`verify:scope`（36 项五档矩阵）
都覆盖本案例或其修复面。claims 台账：**L152**。

## 界面还原·二期（19 个 PageSpec，2026-11-20）

UI 轮按原型补齐 19 个页面 spec（5 一期 + 19 二期 = 24 个），侧栏分组与原型对齐（采样管理/检测管理/
报告与统计/药剂管理/计量管理 + 一期的化验合规台账/基础配置）：

| 分组 | 页面（spec id） | 关键还原点 |
|---|---|---|
| 采样管理 | plan-list / sample-list / mobile-sampling | 状态机七态页签 + 行操作按状态显隐（when）；建单双发号；登记采样（瓶清单 JSON + 现场质控三勾 + 内核聚合总量）；拒收/超期自动生成异常单；重采经异常单发起；移动端窄卡片样机 |
| 检测管理 | factor-list / method-list / curve-list / qc-chart-list / limit-list / task-list / outsource-list | 因子只停用不删；曲线替代打标；限值 bound_type 结构化 + 状态色；任务全链行操作（开始/录结果/提交/复核/退回/超标处置/发起委外）；复核 RCHK 五个 checkbox；委外 OSCHK 四项 |
| 报告与统计 | report-list / stat-view / trace-view | 汇集/送审/签发三条件/上传回执/作废；查询统计 4 指标卡 + 服务端聚合柱图（judge/factor group）+ 明细回溯；溯源单号探针（六域等值查询勾连上下游） |
| 药剂管理 | reagent-list / issue-list / flow-list / check-list | 库存双列（账面/暂扣）；入库/报损抽屉；领用四硬拦截 + 双签 + 作废；流水冲销（reversed 打标）；盘点三步（开单冻结快照/实盘 upsert/结转第二人） |
| 计量管理 | equip-list / eqrec-list | 器具启停；校验记录合格/不合格分流命令（台账回写） |
| 工作台 | overview（改版） | 七域待办计数 + 过期/超标提醒（countWhere），处理入口在各业务页行操作 |

**relation 下拉**（本轮发现并启用的平台能力）：DataForm 字段 `type:"relation"` + `{resource, labelField, valueField}`
让人员/因子/曲线/限值/批次/任务等选择器从数据表取选项——一期全部是静态 options，二期动态化。

**JSON 文本域兜底**：瓶清单/委外结果行/盘点实盘行/报告汇集行这四处行编辑，本期用 JSON textarea +
命令层 `fromJSON` 容错（UI 字符串、API 数组两态都吃）——行编辑物料是登记缺口。

**参数/角色/日志三页映射平台**：配置参数（modu_param）走 `PUT /api/params`；角色与权限、变更日志映射
平台系统管理页（用户/角色/审计）——不重复建模，登记说明。


## 对外 REST 接口（api.json）

- 形状声明 `.modu/api.json`：13 个只读资源（采样单/瓶/子单/任务/委外/报告/药剂/领用/流水/因子/限值/器具/计划）+ 1 个聚合 `sample-chains`（采样单+瓶+子单，固定 1+K 请求）+ 21 条命令（写只走命令）。
- 响应统一信封 `{ "code": 200, "message": "Success", "data": … }`：列表在 `data.items`（含 `total/limit/offset`），单条 `data` 直接是行；失败 `code` = HTTP 状态、`message` 以业务码开头、`data` = null（`/docs` 与 `/openapi.json` 不套信封）。
- 文档：`GET /openapi.json`（OpenAPI 3.1，49 paths）与 `GET /docs`（Swagger UI，免鉴权）；按六模块 `group` 分组（采样管理/检测管理/报告与统计/药剂管理/基础配置/计量管理），资源与命令共组。
- 调用方：`lab-erp`（`api.json#clients`，keyRef=`LAB_API_KEY`，绑定 IAM 服务用户 `api-lab`，角色 `r-api-lab-erp` 按 `modu.resource.modu_app.<table>.read` + 命令码 tenant 授权；密钥只在 `~/.modu-lab-api-key`，清单里是 `LAB_API_KEY_FILE` 引用）。
- 语法：`GET /v1/<resource>?status=已拒收&limit=2`，鉴权 `Authorization: Bearer <key>`。查询键与算子都由 api.json 的 `filters` 绑定（字符串 = 等于；对象可写 `{ "field": "sample_date", "operator": "gte" }`），调用方只传值；值自带算子（`?filter[status]=eq.已拒收`）的 PostgREST 写法仍兼容。
