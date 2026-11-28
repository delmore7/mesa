# MBEL wasm build

The vendored `mbel.wasm` is the **upstream committed release artifact** for
`v0.5.0`, which upstream itself gates with `tools/check_abi.mjs` (export set,
manifest deep-equality, `engineVersion` cross-check, smoke calls). The
v0.3.7-era problem — a stale committed playground artifact diverging from
source — no longer exists.

| Field | Value |
| --- | --- |
| Upstream | <https://github.com/dimon-83/mbel> |
| Tag | `v0.5.0` |
| Commit | `64f7cf64cf7759a7c1100bb7a38f65295e7331bf` |
| Artifact | `playground/mbel.wasm` (js-string builtins, wasm-gc) |
| MoonBit | `0.10.19+97801ee1b` (moon CLI `0.1.20261029`) |
| SHA-256 | `82a8f661d603a81fc1fc14519613f2178ec66df326b4a44a60c64ec145ba264e` |
| License | Apache-2.0 (see `third_party/mbel/`) |

Shared baseline: **modu uses the identical artifact**
(`modu-server/dist/mbel-vendor/mbel-0.5.0.wasm`, kernel constants pinned to the
same SHA-256). Cross-repo semantics gate: `scripts/mbel-corpus.mjs` +
`docs/mbel-alignment.md` — re-run after any mbel upgrade on either side.

## Runtime contract

```ts
const module = await WebAssembly.compile(bytes, {
  builtins: ["js-string"],
  importedStringConstants: "_",
});
const { exports } = await WebAssembly.instantiate(module, {
  // v0.5.0：now 导入是 i64（必须 BigInt），值域 Unix 毫秒（wasm 内部 ×1e6 转纳秒）。
  // 上游嵌入文档的 `Date.now()` 配方漏了 BigInt——传 Number 在调用 now() 时抛错，
  // 传纳秒值则 now() Int64 溢出为负。两者都实测过。
  __moonbit_time_unstable: { now: () => BigInt(Date.now()) },
});
```

Exports (16): `eval_expr`, `eval_checked`, `eval_with_functions`,
`eval_with_limits`, `describe_functions`, `dump_ast`, `disassemble`,
`eval_jexl`, `describe_abi`, `abi_layout`, and the session family
(`create_session` / `eval_session` / `describe_session` / `configure_session`
/ `release_session`).

The adapter must always pass the third `engine` argument (`"walk"` or
`"vm"`); omitting it throws `illegal cast`. The classic dialect
(`eval_jexl`) is not used by the product.

## Error envelope change (v0.5.0)

Every failure now returns `{"$error": string, "$code": string, "$pos"?: …}`.
`$error`/`$undef`/`$inf`/`$nan` shapes are backward compatible with our
`normalizeRaw`; `$code` is additive and may replace message matching later
(see `errors.ts`).

## Upgrade / rebuild

Upstream commits a verified artifact per release, so an upgrade is:

```bash
git clone --depth 1 --branch <tag> https://github.com/dimon-83/mbel.git mbel
node mbel/tools/check_abi.mjs           # upstream gate, run inside mbel/
cp mbel/playground/mbel.wasm packages/expression-mbel/wasm/mbel.wasm
shasum -a 256 packages/expression-mbel/wasm/mbel.wasm \
  > packages/expression-mbel/wasm/mbel.wasm.sha256
# 同步 modu vendor + kernel 常量（版本/SHA-256），复跑 scripts/mbel-corpus.mjs
```

A from-source rebuild (if ever needed) uses MoonBit `0.10.19+97801ee1b`
(`moon build --target wasm-gc --release`, artifact
`_build/wasm-gc/release/build/playground/web/web.wasm`) — then re-run the
upstream `check_abi.mjs` before vendoring.
