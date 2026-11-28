/**
 * 坏 spec 语料（ai-harness.md §6.3）：**语料即行为快照**。
 *
 * 每条都从 canonical 的 `EXAMPLE_SPEC` 派生一个具体坏法，配一个「必须出现」的错误关键词。
 * 门禁断言两件事：① 它现在确实失败；② 失败理由还是原来那个。
 *
 * 为什么值得当资产维护：模型幻觉的形状是有限的（发明物料、少字段、编属性名、写错引用、
 * 版本号想当然），把它们钉成语料以后，任何校验器放宽都会在这里红——**放宽必须是有意的**。
 */
import { EXAMPLE_SPEC } from "../../packages/core/src/ai/prompt.ts";

export interface BadSpecCase {
  id: string;
  /** 这个坏法对应模型常犯的错 */
  why: string;
  spec: unknown;
  /** 期望在 errors 里出现的子串（不是逐字全文——错误文案会变，判定行为不变） */
  expect: string;
}

export const BAD_SPEC_CASES: BadSpecCase[] = [
  {
    id: "unknown-material",
    why: "模型发明一个看起来很像的物料名",
    spec: { ...EXAMPLE_SPEC, elements: { ...EXAMPLE_SPEC.elements, rogue: { type: "NotAMaterial", props: {} } } },
    expect: "NotAMaterial",
  },
  {
    id: "wrong-version",
    why: "按旧版（v1）或想当然的版本号输出",
    spec: { ...EXAMPLE_SPEC, version: 1 },
    expect: "version",
  },
  {
    id: "missing-root",
    why: "漏了 root 指针",
    spec: (() => {
      const { root: _root, ...rest } = EXAMPLE_SPEC as Record<string, unknown>;
      return rest;
    })(),
    expect: "PageSpec",
  },
  {
    id: "dangling-child",
    why: "children 里引用了不存在的元素 id",
    spec: { ...EXAMPLE_SPEC, elements: { ...EXAMPLE_SPEC.elements, ghost: { type: "Stack", children: ["not-there"] } } },
    expect: "not-there",
  },
  {
    id: "dangling-root",
    why: "root 指向一个不存在的元素 id",
    spec: { ...EXAMPLE_SPEC, root: "no-such-root" },
    expect: "no-such-root",
  },
  /*
   * 纠正（2026-11-26）：未知属性**一直**是 error（放在 element.props 下时，如
   * `{ type: "DataTable", props: { bogusProp: 1 } }` → 报「无此属性」并列出可用清单）。
   * 此前记录的「能过」是探针把键写在了元素顶层，不是属性——那条结论作废。
   */
];
