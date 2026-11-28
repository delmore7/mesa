/**
 * 一条提案的只读详情（P1：语义 diff + 技术视图 + 下一步命令）。
 *
 * 边界：这里**不提供应用/回滚按钮**。应用与回滚要写配置，属于 CLI
 * （`modu change apply` / `modu change rollback`）。驾驶舱只把命令摆出来，让人复制。
 */
import type { ReactElement } from "react";
import { Alert, App as AntdApp, Button, Collapse, Descriptions, Space, Tag, Typography } from "antd";
import { CopyOutlined } from "@ant-design/icons";

import { CHANGE_SET_STATUS_LABEL, type ChangeSet } from "../../proposal/changeSet.ts";
import type { CockpitProposalConflict } from "../../cockpit/types.ts";

const STATUS_COLOR: Record<string, string> = {
  draft: "default",
  submitted: "processing",
  approved: "blue",
  rejected: "red",
  applied: "green",
  rolled_back: "orange",
  failed: "red",
};

export function CommandLine({ command, label }: { command: string; label?: string }): ReactElement {
  const { message } = AntdApp.useApp();
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(command);
      message.success(`已复制：${command}`);
    } catch {
      message.warning(`复制失败，请手动执行：${command}`);
    }
  };
  return (
    <Space size={6} wrap>
      {label ? <Typography.Text type="secondary" style={{ fontSize: 12 }}>{label}</Typography.Text> : null}
      <Typography.Text code style={{ fontSize: 12 }}>{command}</Typography.Text>
      <Button size="small" icon={<CopyOutlined />} onClick={() => void copy()}>
        复制
      </Button>
    </Space>
  );
}

/** `after` 的只读摘要（不展开整份 JSON，避免详情页变成代码浏览器） */
function afterSummary(after: unknown): string {
  if (Array.isArray(after)) return `数组 · ${after.length} 项`;
  if (after && typeof after === "object") {
    const keys = Object.keys(after as Record<string, unknown>);
    return `对象 · ${keys.length} 个字段（${keys.slice(0, 6).join(", ")}${keys.length > 6 ? "…" : ""}）`;
  }
  return typeof after;
}

/**
 * 同目标撞车的横幅（审批前必须看得见的那件事）。
 *
 * 措辞分开是因为两种撞车的后果不同：覆盖式目标（`.modu/<name>.json`，整份配置挤在一个
 * 文件里）后应用的那份会**整文件覆盖**前一份；而 `.modu/specs/<id>.json` 这类
 * 「一对象一文件」的目标只是基线作废，重做草稿就能救。
 */
function ConflictBanner({ conflicts }: { conflicts: CockpitProposalConflict[] }): ReactElement | null {
  if (conflicts.length === 0) return null;
  const exclusive = conflicts.filter((conflict) => conflict.overwrite);
  return (
    <Alert
      type={exclusive.length > 0 ? "error" : "warning"}
      showIcon
      message={`${conflicts.length} 个目标上还有别的未应用提案${exclusive.length > 0 ? `（其中 ${exclusive.length} 个是覆盖式目标，互斥）` : ""}`}
      description={
        <Space direction="vertical" size={2}>
          {conflicts.map((conflict) => (
            <Typography.Text key={conflict.target} style={{ fontSize: 12 }}>
              <Typography.Text code>{conflict.target}</Typography.Text> ← {conflict.with.join("、")}（
              {conflict.overwrite ? "覆盖式目标：两份都批了也只能活一份，后应用的要把前一份的改动重进来" : "同一目标：先应用的那份会让另一份的基线作废"}）
            </Typography.Text>
          ))}
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            基线校验在应用器（`modu change apply`）里跑，这里只是提前说出来：批之前决定哪份才是要的那份。
          </Typography.Text>
        </Space>
      }
    />
  );
}

export function ChangeDetail({ changeSet, conflicts = [] }: { changeSet: ChangeSet; conflicts?: CockpitProposalConflict[] }): ReactElement {
  const conflictTargets = new Map(conflicts.map((conflict) => [conflict.target, conflict]));
  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      <ConflictBanner conflicts={conflicts} />
      <Descriptions
        size="small"
        column={2}
        items={[
          { key: "id", label: "id", children: <Typography.Text code>{changeSet.id}</Typography.Text> },
          { key: "status", label: "状态", children: <Tag color={STATUS_COLOR[changeSet.status]}>{CHANGE_SET_STATUS_LABEL[changeSet.status]}</Tag> },
          { key: "author", label: "作者", children: `${changeSet.author.kind}/${changeSet.author.id}` },
          { key: "created", label: "提交", children: new Date(changeSet.createdAt).toLocaleString() },
          ...(changeSet.workItemId
            ? [{ key: "workitem", label: "工作项", children: <Typography.Text code>{changeSet.workItemId}</Typography.Text>, span: 2 }]
            : []),
          {
            key: "verification",
            label: "机器判决",
            // 门禁是硬的：没有判决 apply 会被 409 拒。这里提前说清，别让人点了命令才发现。
            children: changeSet.verification ? (
              <Space size={6} wrap>
                <Tag color={changeSet.verification.status === "passed" ? "green" : "red"}>
                  {changeSet.verification.status === "passed" ? "通过" : "未通过"}
                </Tag>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {changeSet.verification.gates.map((gate) => gate.id).join("、")} · {changeSet.verification.by} @{" "}
                  {new Date(changeSet.verification.at).toLocaleString()} · 内容{" "}
                  <Typography.Text code style={{ fontSize: 12 }}>{changeSet.verification.afterHash.slice(0, 19)}…</Typography.Text>
                </Typography.Text>
              </Space>
            ) : (
              <Space size={6} wrap>
                <Tag color="orange">未验证</Tag>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  先跑 <Typography.Text code style={{ fontSize: 12 }}>modu change verify</Typography.Text>；否则 apply 会被硬门禁拒绝（除非显式 --allow-unverified）
                </Typography.Text>
              </Space>
            ),
            span: 2,
          },
          ...(changeSet.decision
            ? [
                {
                  key: "decision",
                  label: changeSet.status === "rejected" ? "退回" : "批准",
                  children: `${changeSet.decision.by} @ ${new Date(changeSet.decision.at).toLocaleString()}${changeSet.decision.note ? ` —— ${changeSet.decision.note}` : ""}`,
                  span: 2,
                },
              ]
            : []),
          ...(changeSet.apply
            ? [
                {
                  key: "apply",
                  label: "应用",
                  children: `${changeSet.apply.by} @ ${new Date(changeSet.apply.at).toLocaleString()}（${changeSet.apply.channel} / ${changeSet.apply.result}）`,
                  span: 2,
                },
              ]
            : []),
          ...(changeSet.rollback
            ? [
                {
                  key: "rollback",
                  label: "回滚",
                  children: `${changeSet.rollback.by}${changeSet.rollback.reason ? ` —— ${changeSet.rollback.reason}` : ""}`,
                  span: 2,
                },
              ]
            : []),
        ]}
      />

      <Typography.Text strong style={{ fontSize: 13 }}>
        变更项（{changeSet.items.length}）
      </Typography.Text>
      <Space direction="vertical" size={8} style={{ width: "100%" }}>
        {changeSet.items.map((item) => (
          <div
            key={`${item.kind}:${item.target}`}
            style={{ border: "1px solid #eee7d8", borderRadius: 8, padding: "8px 10px", background: "#fffdf8" }}
          >
            <Space size={6} wrap>
              <Tag>{item.kind}</Tag>
              <Typography.Text code style={{ fontSize: 12 }}>{item.target}</Typography.Text>
              {item.beforeHash ? (
                <TooltipHash hash={item.beforeHash} />
              ) : (
                <Tag color="green">新增</Tag>
              )}
              {conflictTargets.get(item.target)?.overwrite ? <Tag color="red">覆盖式目标</Tag> : null}
            </Space>
            <Typography.Paragraph style={{ whiteSpace: "pre-wrap", margin: "6px 0 4px", fontSize: 12 }}>
              {item.diff?.trim() || "（没有语义 diff：候选内容见下方技术视图）"}
            </Typography.Paragraph>
            <Collapse
              ghost
              size="small"
              items={[
                {
                  key: "after",
                  label: <Typography.Text type="secondary" style={{ fontSize: 12 }}>技术视图 · {afterSummary(item.after)}</Typography.Text>,
                  children: (
                    <pre style={{ maxHeight: 280, overflow: "auto", background: "#faf7ef", padding: 8, borderRadius: 6, fontSize: 11 }}>
                      {JSON.stringify(item.after, null, 2)}
                    </pre>
                  ),
                },
              ]}
            />
          </div>
        ))}
      </Space>

      {changeSet.status === "approved" ? (
        <CommandLine label="下一步（在 CLI 应用）：" command={`modu change apply ${changeSet.id} --target uat`} />
      ) : null}
      {changeSet.status === "applied" ? (
        <Space direction="vertical" size={4}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            已应用。要回滚就复制下面这条（驾驶舱不执行）。
          </Typography.Text>
          <CommandLine command={`modu change rollback ${changeSet.id}`} />
        </Space>
      ) : null}
      {changeSet.status === "failed" ? (
        <Space direction="vertical" size={4}>
          <Typography.Text type="danger" style={{ fontSize: 12 }}>
            应用失败：先看审计与备份，再决定重试或回滚。驾驶舱不自动修复。
          </Typography.Text>
          <CommandLine command={`modu change rollback ${changeSet.id}`} />
        </Space>
      ) : null}
      {changeSet.status === "submitted" ? (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          批准后仍需在 CLI 应用；应用目标先 UAT，验证通过再 env promote 到 prod。
        </Typography.Text>
      ) : null}
    </Space>
  );
}

function TooltipHash({ hash }: { hash: string }): ReactElement {
  return (
    <Typography.Text type="secondary" style={{ fontSize: 11 }} title={hash}>
      修改前 {hash.slice(0, 18)}…
    </Typography.Text>
  );
}
