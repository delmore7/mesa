# 待修：`persist.resource` 用模型 id 时静默不写（提案 · 2026-11-16）

## 现象

命令的 `persist` 步骤写 `"resource": "notification"`（**模型 id**，与 `models.json` 的 `id` 一致）时：

- `modu check` 通过（校验器接受模型 id）；
- 执行返回 `{"ok": true, "data": {"patches": [{"resource": "notification", …}]}}`；
- **但表里没有这一行**，也没有任何错误或审计提示。

同一份配置把它改成完整资源 id `"resource": "modu_app.notifications"` 后立刻正常落库
（实测：`examples/notify` 的 `notify.send`，2026-11-16）。

## 为什么危险

`ok: true` + `patches` 会让人以为写成功了。这类「成功但不写」比报错严重得多：
调度里连跑几天都没人发现，等发现时数据已经缺了一段（与 `trend.snapshot.gates`
静默 no-op 是同一类事故）。

## 两种可能的修法

1. **执行期快速失败**（推荐）：`uow.insert/update` 解析不到资源时抛
   `PERSIST_RESOURCE_UNKNOWN`，把「模型 id 也能用」这件事明确成「只能用完整 id」；
2. **执行期做映射**：模型 id → `modu_app.<table>`，与校验器口径一致。但要先确认
   「同 id 多 schema」不存在，否则映射有歧义。

不论选哪个，**校验器与执行器必须同一口径**；现在是校验说行、执行静默跳过。

## 影响面

所有把 `persist.resource` 写成模型 id 的项目。已知：`examples/water-quality` 的
`measurement.create` 用的是模型 id（`measurement`）——需要确认它在自己那套数据源
（`proxy`）下是否真的写进去了；如果是，说明只有某些 datasource 组合会静默跳过，
那第 1 种修法还要覆盖「资源解析成功但 target 无写实现」的情况。

## 顺带发现的第二条

`persist.values` 里的 `$input.<字段>` 在字段缺省时**不报错**（`readRecordValues` 返回
`undefined` 吗？实测是抛 `STEP_REF_DANGLING`，这条是好的）——但 `validate` 阶段没有
对齐「persist 引用了未声明的 input 字段」，要等执行期才炸。建议 check 阶段补一条静态校验
（`PERSIST_REF_UNKNOWN`），把问题提前到交付前。
