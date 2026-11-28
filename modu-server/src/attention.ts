/**
 * 注意力视图（agent-delivery-loop.md §5-P2）：**现算**「现在需要人处理什么」，不落盘。
 *
 * 为什么不做成一张表：注意力是提案状态 + 目标文件现状的投影，落盘就会和它们漂移。
 * 分桶按「为什么需要你」而不是按状态名——状态名说不了「你现在得做什么」。
 */
import { hashOfFile, listProposals, readProposal } from "./proposalStore.ts";

export type AttentionBucketId = "verify-failed" | "unverified" | "stale" | "pending-decision" | "unlinked";

export interface AttentionItem {
  id: string;
  title: string;
  bucket: AttentionBucketId;
  /** 一句话：为什么需要人 + 该干什么 */
  why: string;
}

export interface AttentionResult {
  buckets: { id: AttentionBucketId; label: string; items: AttentionItem[] }[];
  totals: Record<AttentionBucketId, number>;
  /** 无法判断的提案（坏信封等），照实列出，不算进桶 */
  problems: string[];
}

const LABEL: Record<AttentionBucketId, string> = {
  "verify-failed": "判决未通过（改内容后重验）",
  unverified: "未验证（apply 会被硬门禁拒）",
  stale: "目标已变（beforeHash 对不上，需重提交）",
  "pending-decision": "等人批准",
  unlinked: "没挂工作项（证据链断）",
};

const ORDER: AttentionBucketId[] = ["verify-failed", "unverified", "stale", "pending-decision", "unlinked"];

export function attentionItems(projectDir: string): AttentionResult {
  const { entries, problems } = listProposals(projectDir);
  const items: AttentionItem[] = [];

  for (const entry of entries) {
    if (entry.broken) continue;
    const read = readProposal(projectDir, entry.id);
    if (!read.ok || !read.changeSet) {
      problems.push(`${entry.id}: ${read.problems.join("；")}`);
      continue;
    }
    const changeSet = read.changeSet;
    if (!["submitted", "approved"].includes(changeSet.status)) continue;

    const push = (bucket: AttentionBucketId, why: string) =>
      items.push({ id: changeSet.id, title: changeSet.title, bucket, why });

    if (changeSet.verification?.status === "failed") push("verify-failed", "判决 failed：按 errors 修内容后重跑 modu change verify");
    else if (!changeSet.verification) push("unverified", "没有机器判决：modu change verify 之后才能 apply（或显式 --allow-unverified）");

    if (changeSet.items.some((item) => hashOfFile(projectDir, item.target) !== item.beforeHash)) {
      push("stale", "目标文件在提案生成后被改过：需要重新提交，否则 apply 会 409");
    }
    if (changeSet.status === "submitted") push("pending-decision", "已提交未批准：驾驶舱 or modu change show 后决定");
    if (!changeSet.workItemId) push("unlinked", "没挂工作项：modu change verify --work-item wi-… 补上证据链");
  }

  const buckets = ORDER.map((id) => ({ id, label: LABEL[id], items: items.filter((item) => item.bucket === id) }));
  const totals = Object.fromEntries(ORDER.map((id) => [id, buckets.find((bucket) => bucket.id === id)?.items.length ?? 0])) as Record<
    AttentionBucketId,
    number
  >;
  return { buckets, totals, problems };
}
