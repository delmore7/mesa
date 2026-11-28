# MBEL 双端对拍报告（E5）

> 生成：2026-11-07T01:04:34.371Z · 脚本：`scripts/mbel-parity.mjs`（modu 仓库路径可用 `MBEL_PARITY_MODU_REPO` 覆盖；任一侧升级 wasm 必须重跑并更新本报告）
> 结论：**85 例，值相等 73，双端同错同码 12，已裁决已知分歧 0，未决分歧 0**。

## 备案

| 项 | 值 |
|---|---|
| 引擎 wasm（packages/expression-mbel/wasm/mbel.wasm） | `82a8f661d603a81fc1fc14519613f2178ec66df326b4a44a60c64ec145ba264e` |
| modu wasm（packages/core/src/mbel/vendor/mbel-0.5.0.wasm） | `82a8f661d603a81fc1fc14519613f2178ec66df326b4a44a60c64ec145ba264e` |
| modu 内核钉版（MBEL_WASM_SHA256） | `82a8f661d603a81fc1fc14519613f2178ec66df326b4a44a60c64ec145ba264e` |
| 上游版本 | dimon-83/mbel v0.3.7（modu 内核 `MBEL_VERSION`；引擎 BUILD.md 钉 commit 0cf0b904） |

> 两侧同上游版本、wasm 字节不同（各自构建）。对拍证明的是**语义等价**，不是字节等价。

## 发现与裁决

### #1 · `now()` 时基（历史发现，**v0.5.0 已解决**）

- **第一轮发现**（0.3.7 时代）：modu 侧 `now()` 返回负的 uptime 形态值（Int64 溢出），与
  `date()` 的 epoch-ns 锚点不自洽；当时裁决「规则禁用 now()」+ modu 开卡（claims L20）。
- **根因**：v0.5.0 的 ABI 是宿主传 **Unix 毫秒 i64**、wasm 内部 ×1e6 转纳秒；旧钩子传纳秒
  → 溢出为负。两端钩子现已同构（`BigInt(Date.now())`，见引擎 worker.ts 注释）。
- **现状**：85/85 全等（含 now()），`now() > date(…)` 自洽、为墙钟 epoch-ns——**旧裁决撤销**，
  now() 可在规则中使用（双端语义一致）。

## functionsVersion 口径

- 引擎表达式函数面由引擎侧函数文件定义（`workflow-expression.schema.json` 的 `functionsVersion` 记录校验所用版本/哈希）；
  modu 的项目 UDF **不透传**——modu 编译器对规则表达式只接受单比较子句（函数调用形态当前整体拒绝），
  因此「引擎函数面之外的函数」在编译期已被拦下，不需要运行时函数面对齐。
- 本报告的 `rule:*` 语料含 `len`/`upper`/`first`/`matches` 等常见函数，用于观测双端函数面重叠度
  （这些函数双端逐例相等）。

## 逐例结果

| 语料 | 表达式 | 判定 | 分歧详情 |
|---|---|---|---|
| conf:int 加法 | `1 + 2` | MATCH |  |
| conf:float 加法 | `1.5 + 2` | MATCH |  |
| conf:字符串拼接 | `"a" + "b"` | MATCH |  |
| conf:int + string 是类型错误（方言锁定 standard 的锚点） | `1 + "a"` | MATCH-ERROR |  |
| conf:除法得 float | `10 / 4` | MATCH |  |
| conf:取模 | `7 % 3` | MATCH |  |
| conf:科学计数 | `1e3` | MATCH |  |
| conf:一元负号 | `-x` | MATCH |  |
| conf:string * int 是类型错误 | `'x' * 3` | MATCH-ERROR |  |
| conf:优先级 | `2 * 3 + 1 == 7` | MATCH |  |
| conf:与/或 | `true && false \|\| true` | MATCH |  |
| conf:非 | `!(1 > 2)` | MATCH |  |
| conf:链式区间 | `x >= 1 && x <= 10` | MATCH |  |
| conf:字符串大小写敏感 | `'A' == 'a'` | MATCH |  |
| conf:null 相等 | `null == null` | MATCH |  |
| conf:成员访问 | `x.y` | MATCH |  |
| conf:数组下标 | `x.items[0]` | MATCH |  |
| conf:字面量数组下标 | `[1, 2, 3][1]` | MATCH |  |
| conf:字符串键 | `x['key']` | MATCH |  |
| conf:first().成员 | `first(items).n` | MATCH |  |
| conf:未定义名 → $undef | `missing` | MATCH-ERROR |  |
| conf:未定义链 → $undef | `missing.deep` | MATCH-ERROR |  |
| conf:对象缺键 → $undef | `x.missingNoFallback` | MATCH-ERROR |  |
| conf:未知名参与运算 → 类型错误 | `ghost + 1` | MATCH-ERROR |  |
| conf:三元 | `1 > 0 ? 'y' : 'n'` | MATCH |  |
| conf:?? 兜底 | `x ?? 5` | MATCH |  |
| conf:matches（RE2） | `'hello' matches '^h.*o$'` | MATCH |  |
| conf:string() 转换 | `'v' + string(1)` | MATCH |  |
| conf:upper | `upper('ab')` | MATCH |  |
| conf:split 管道 | `'a,b,c' \| split(',')` | MATCH |  |
| conf:date() epoch 锚点 | `date("2024-01-01")` | MATCH |  |
| conf:date() 纯日期 = 当日 00:00:00Z（UTC，不是本地时区） | `date("2024-01-02")` | MATCH |  |
| conf:date() 带偏移字符串归一到 UTC 时刻（08:00+08:00 = 00:00Z） | `date("2024-01-01T08:00:00+08:00")` | MATCH |  |
| conf:date 日期差 = 24h（一天必须写 24h，UTC 域无 DST） | `date("2024-01-02") - date("2024-01-01") == duration("24h")` | MATCH |  |
| conf:date + duration 加法 | `date("2024-01-01") + duration("8h")` | MATCH |  |
| conf:duration() 纳秒 | `duration("1h")` | MATCH |  |
| conf:duration 无天单位（文档未载的产物语义；一天写 24h） | `duration("1d")` | MATCH-ERROR |  |
| conf:now() 是整数（不锚定值——与时基有关；时间规则请显式传参） | `now()` | MATCH |  |
| conf:区间 .. | `1..3` | MATCH |  |
| conf:sum | `sum(arr)` | MATCH |  |
| conf:len（数组计数用 len，count 不支持数组） | `len(arr)` | MATCH |  |
| conf:count 对数组报错（本产物语义；文档宣称相反） | `count(arr)` | MATCH-ERROR |  |
| conf:map 具名形态 | `map(items, .price)` | MATCH |  |
| conf:map 管道形态 | `items \| map(.price)` | MATCH |  |
| conf:filter 具名形态 | `filter(items, .price > 1)` | MATCH |  |
| conf:相对过滤 items[.price <= 2] | `items[.price <= 2]` | MATCH |  |
| conf:管道链 map→sum | `items \| map(.price) \| sum()` | MATCH |  |
| conf:groupBy | `groupBy(items, .dept)` | MATCH |  |
| conf:keys | `keys(m)` | MATCH |  |
| conf:values | `values(m)` | MATCH |  |
| conf:join | `join(items \| map(.n), '-')` | MATCH |  |
| conf:min / max | `min(arr) + max(arr)` | MATCH |  |
| conf:abs / round / floor | `abs(0 - 5) + round(1.6) + floor(1.9)` | MATCH |  |
| conf:语法错误 | `1 +` | MATCH-ERROR |  |
| conf:管道后非调用 | `arr \| contains(2)` | MATCH-ERROR |  |
| rule:gt-number | `form.amount > 1000` | MATCH |  |
| rule:gt-number-false | `form.amount > 1000` | MATCH |  |
| rule:ge-lte | `form.days >= 1 && form.days <= 3` | MATCH |  |
| rule:eq-string | `form.type == 'travel'` | MATCH |  |
| rule:ne-string | `form.type != 'annual'` | MATCH |  |
| rule:in-array | `form.type in ['travel', 'meal']` | MATCH |  |
| rule:in-array-miss | `form.type in ['travel', 'meal']` | MATCH |  |
| rule:eq-bool | `form.urgent == true` | MATCH |  |
| rule:eq-bool-false-literal | `form.urgent == false` | MATCH |  |
| rule:empty-string | `form.reason != ''` | MATCH |  |
| rule:chinese-eq | `form.name == '张三'` | MATCH |  |
| rule:date-string-compare | `form.start > '2026-01-01'` | MATCH |  |
| rule:date-string-eq | `form.start == '2026-08-19'` | MATCH |  |
| rule:arithmetic-in-condition | `form.a + form.b > 100` | MATCH |  |
| rule:ternary | `form.days > 3 ? 'hr' : 'manager'` | MATCH |  |
| rule:null-coalesce | `form.note ?? '无备注'` | MATCH |  |
| rule:null-compare | `form.value == null` | MATCH |  |
| rule:nested-member | `form.attachments[0].name` | MATCH |  |
| rule:first-member | `first(form.items).n` | MATCH |  |
| rule:matches | `form.code matches '^WQ-'` | MATCH |  |
| rule:truthy-bare-variable | `form.urgent` | MATCH |  |
| rule:or-combo | `form.days > 3 \|\| form.urgent` | MATCH |  |
| rule:string-concat-compare | `form.code == 'WQ' + '-01'` | MATCH |  |
| rule:number-string-eq | `form.qty == 5` | MATCH |  |
| rule:undefined-member | `form.missing.deep` | MATCH-ERROR |  |
| rule:undefined-name | `ghost + 1` | MATCH-ERROR |  |
| rule:len-of-string | `len(form.name)` | MATCH |  |
| rule:upper | `upper(form.code)` | MATCH |  |
| rule:float-compare | `form.rate > 0.1` | MATCH |  |
| rule:modulo | `form.qty % 2 == 0` | MATCH |  |
