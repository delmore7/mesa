# MBEL 双端对拍报告（E5）

> 生成：2026-11-07T00:36:47.978Z · 工具：`scripts/mbel-corpus.mjs`
> 对拍原则：**直接比较两份 wasm 的原始输出 JSON 字节**，绕开双方错误映射层——这是
> 表达式语义一致性的唯一权威证据。

## 双端构建（v0.5.0 统一基线）

> 2026-11-07 升级：v0.3.7 时代双端各自从源码构建（哈希不同）；现统一为
> **上游 v0.5.0 提交物**（上游自此自带 `tools/check_abi.mjs` 门禁的权威产物），
> 双端字节完全一致。时间语义随上游 0.4.x 修复：`now()`/`date()`/`duration()`
> 统一 int64 纳秒（详见 [BUILD.md](../packages/expression-mbel/wasm/BUILD.md)
> 的宿主时钟契约——宿主须返回 i64 毫秒 **BigInt**）。

| 端 | 构建 | SHA-256 |
|---|---|---|
| workflow-server | `packages/expression-mbel/wasm/mbel.wasm` ← 上游 `playground/mbel.wasm` | `82a8f661d603a81fc1fc14519613f2178ec66df326b4a44a60c64ec145ba264e` |
| modu | `packages/core/src/mbel/vendor/mbel-0.5.0.wasm`（同一字节） | `82a8f661d603a81fc1fc14519613f2178ec66df326b4a44a60c64ec145ba264e` |

## 语料与结果

分组：算术 / 比较 / 逻辑 / 路径与 undef / 三元 / 时间与 duration / UDF（`contracts/examples/functions.json`）/ 错误预算。

| # | 表达式 | 引擎输出（原始） | 双端一致 |
|---|---|---|---|
| arith-01 | `1 + 2 * 3` | `7` | 一致 |
| arith-02 | `(1 + 2) * 3` | `9` | 一致 |
| arith-03 | `10 / 4` | `2.5` | 一致 |
| arith-04 | `7 % 3` | `1` | 一致 |
| arith-05 | `-form.amount + 1000` | `140` | 一致 |
| arith-06 | `form.amount * (1 + vars.rate)` | `971.8` | 一致 |
| arith-07 | `1/3` | `0.3333333333333333` | 一致 |
| cmp-01 | `form.amount > 500 && form.type == "travel"` | `true` | 一致 |
| cmp-02 | `form.reason != ""` | `true` | 一致 |
| cmp-03 | `vars.quota >= 100000` | `true` | 一致 |
| cmp-04 | `form.amount <= 0` | `false` | 一致 |
| cmp-05 | `"a" < "b"` | `true` | 一致 |
| logic-01 | `true && false` | `false` | 一致 |
| logic-02 | `true || false` | `true` | 一致 |
| logic-03 | `!form.nested.deep.flag` | `false` | 一致 |
| logic-04 | `false && 1/0` | `false` | 一致 |
| path-01 | `form.amount` | `860` | 一致 |
| path-02 | `form.nested.deep.flag` | `true` | 一致 |
| path-03 | `form.missing` | `{"$undef":true}` | 一致 |
| path-04 | `form.missing.deeper` | `{"$undef":true}` | 一致 |
| path-05 | `initiator.id` | `"u1"` | 一致 |
| path-06 | `unknown_root.amount` | `{"$undef":true}` | 一致 |
| ternary-01 | `form.amount > 500 ? "high" : "low"` | `"high"` | 一致 |
| ternary-02 | `true ? 1 : 1/0` | `1` | 一致 |
| udf-01 | `addDays(0, 2)` | `172800000000000` | 一致 |
| udf-02 | `diffDays(86400000000000 * 3, 0)` | `3` | 一致 |
| udf-03 | `addDays(form.amount, 1)` | `86400000000860` | 一致 |
| udf-04 | `unknownUdf(1)` | `{"$error":"Jexl Function unknownUdf is not defined.","$c` | 一致 |
| time-01 | `date("2026-11-07") - date("2026-11-06")` | `86400000000000` | 一致 |
| time-02 | `date("2026-11-06") + duration("24h") == date("2026-11-07")` | `true` | 一致 |
| time-03 | `duration("1h") + duration("30m")` | `5400000000000` | 一致 |
| err-01 | `1/0` | `{"$inf":true}` | 一致 |
| err-02 | `0/0` | `{"$nan":true}` | 一致 |
| err-03 | `((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((1)))))))))))))))…` | `1` | 一致 |
| err-04 | `((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((((…` | `1` | 一致 |
| err-05 | `form.` | `{"$error":"parse error at 1:6: expected identifier after` | 一致 |
| err-06 | `1 +` | `{"$error":"parse error at 1:4: unexpected end of express` | 一致 |

**结论：37/37 一致（双端同字节产物，含 `$undef`/`$inf`/
深嵌套预算错误等错误形状）。**

复跑命令：

```bash
node scripts/mbel-corpus.mjs --out=docs/mbel-alignment.json
# 默认 modu 路径 = ../../modu/packages/core/src/mbel/vendor/mbel-0.5.0.wasm，
# 异构检出时用 --modu-wasm=<path> 显式指定。
```

## 范围与备注

- 本对拍覆盖 **wasm 作用域**（MBEL standard 方言 + functions 文件 UDF）。
  引擎与前端同步求值器另有的 JS 内置函数扩展（contains/startsWith/upper 等，
  见 `packages/engine/src/expression.ts`）**不在上游 wasm 内**——modu 编译器如需
  使用这些函数必须走 UDF 白名单路线，不得假设引擎函数面。
- `functionsVersion` 语义：UDF 语料使用 `contracts/examples/functions.json`（v1）；
  modu 项目自定义 UDF 不透传给引擎（编译期拒绝引用引擎函数面之外的函数）。
- **升级纪律**：任一端升级 mbel 或重新构建，必须（1）复跑本对拍并更新本报告，
  （2）同步另一端 vendor 产物与内核哈希常量，（3）核对宿主时钟契约（i64 BigInt 毫秒）。
