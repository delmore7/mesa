/**
 * 变更评审（驾驶舱主职；P1 增强 2026-11-04）。
 *
 * 这一面只做两件事：**批准**和**退回**。
 * 「应用 / 回滚」不在这里——它们要写配置，属于 CLI（`modu change apply` / `rollback`）。
 * 详情里的命令只可复制，不可点击执行：点击即改生产配置的入口，是 D6 明确不做的那个东西。
 *
 * 退回必须填原因（端点也会拒），原因进 `decision.note` 与审计。
 * 这不是形式主义：一条没有原因的退回，三个月后没人知道当时为什么否掉。
 */
import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import {
  Alert,
  App as AntdApp,
  Button,
  Card,
  Drawer,
  Empty,
  Input,
  Modal,
  Segmented,
  Space,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import { ReloadOutlined } from "@ant-design/icons";

import { CHANGE_SET_STATUS_LABEL, type ChangeSet, type ChangeSetStatus } from "../../proposal/changeSet.ts";
import type { CockpitProposalConflict, CockpitProposalSummary } from "../../cockpit/types.ts";
import { decideChange, isFailure, loadProposal, loadProposals, type CockpitFailure } from "./api.ts";
import { ChangeDetail } from "./change-detail.tsx";

const STATUS_COLOR: Record<string, string> = {
  draft: "default",
  submitted: "processing",
  approved: "blue",
  rejected: "red",
  applied: "green",
  rolled_back: "orange",
  failed: "red",
};

type Filter = "all" | "submitted" | "approved" | "applied" | "rejected";

const FILTER_LABEL: Record<Filter, string> = {
  all: "全部",
  submitted: "待审",
  approved: "已批准",
  applied: "已应用",
  rejected: "已退回",
};

export function ChangesFace({ onApplied }: { onApplied?: () => void }): ReactElement {
  const { message, modal } = AntdApp.useApp();
  const [entries, setEntries] = useState<CockpitProposalSummary[]>([]);
  const [problems, setProblems] = useState<string[]>([]);
  const [failure, setFailure] = useState<CockpitFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<Filter>("all");
  const [detail, setDetail] = useState<{ changeSet: ChangeSet; conflicts: CockpitProposalConflict[] } | null>(null);
  const [rejecting, setRejecting] = useState<ChangeSet | null>(null);
  const [rejectNote, setRejectNote] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    const result = await loadProposals();
    if (isFailure(result)) setFailure(result);
    else {
      setEntries(result.entries);
      setProblems(result.problems);
      setFailure(null);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const counts = useMemo(() => {
    const map = new Map<Filter, number>([["all", entries.length]]);
    for (const entry of entries) {
      const key = entry.status as Filter;
      if (key in FILTER_LABEL) map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
  }, [entries]);

  const filtered = useMemo(
    () => (filter === "all" ? entries : entries.filter((entry) => entry.status === filter)),
    [entries, filter],
  );

  const act = useCallback(
    async (changeSet: ChangeSet, action: "approve" | "reject", note?: string) => {
      const result = await decideChange(changeSet.id, action, note);
      if (isFailure(result)) {
        modal.error({ title: "没有成功", content: result.problems.join("\n"), width: 640 });
        return false;
      }
      message.success(`${action === "approve" ? "已批准" : "已退回"}：${changeSet.id}`);
      setDetail(null);
      await load();
      onApplied?.();
      return true;
    },
    [load, message, modal, onApplied],
  );

  const openDetail = useCallback(
    async (id: string) => {
      const result = await loadProposal(id);
      if (isFailure(result)) {
        modal.error({ title: "读不到提案", content: result.problems.join("\n") });
        return;
      }
      setDetail({ changeSet: result.changeSet, conflicts: result.conflicts });
    },
    [modal],
  );

  const columns = useMemo(
    () => [
      { title: "提案", dataIndex: "id", width: 230, render: (id: string) => <Typography.Text code copyable style={{ fontSize: 12 }}>{id}</Typography.Text> },
      { title: "标题", dataIndex: "title", ellipsis: true },
      {
        title: "状态",
        dataIndex: "status",
        width: 100,
        render: (status: string) => <Tag color={STATUS_COLOR[status] ?? "default"}>{CHANGE_SET_STATUS_LABEL[status as ChangeSetStatus] ?? status}</Tag>,
      },
      {
        title: "内容",
        dataIndex: "kinds",
        width: 150,
        render: (kinds: string[], row: CockpitProposalSummary) => (
          <Space size={4} wrap>
            {[...new Set(kinds)].map((kind) => (
              <Tag key={kind}>{kind}</Tag>
            ))}
            {row.broken ? <Tag color="red">信封不合法</Tag> : null}
          </Space>
        ),
      },
      {
        /**
         * 目标与撞车（体检 P1 #11 的「更早发现」）：判据全部来自 sidecar 的
         * `targets` / `conflicts`，前端不拿 `items[].target` 自己比对——
         * 「覆盖式目标」的识别口径一旦有两套，列表就会给出「看起来没冲突」的假安心。
         */
        title: "目标 / 撞车",
        dataIndex: "targets",
        width: 210,
        render: (targets: string[], row: CockpitProposalSummary) => (
          <Space direction="vertical" size={2}>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              {targets.length === 0 ? "（读不出目标）" : `${targets.length} 个目标：${targets.slice(0, 2).join("、")}${targets.length > 2 ? "…" : ""}`}
            </Typography.Text>
            {row.conflicts.map((conflict) => (
              <Tooltip
                key={conflict.target}
                title={`与 ${conflict.with.join("、")} 打同一个目标；先应用的那份会让另一份的基线作废${
                  conflict.overwrite ? "。这是覆盖式目标（整份配置文件），两份提案互斥：后应用的必须把前一份的改动重进来" : ""
                }`}
              >
                <Tag color={conflict.overwrite ? "red" : "volcano"}>
                  {conflict.overwrite ? "互斥" : "同目标"} {conflict.target.split("/").pop()} ← {conflict.with.length} 份
                </Tag>
              </Tooltip>
            ))}
          </Space>
        ),
      },
      { title: "项数", dataIndex: "itemCount", width: 64 },
      { title: "作者", dataIndex: "author", width: 120, render: (author: { kind: string; id: string }) => `${author.kind}/${author.id}` },
      {
        title: "时间",
        dataIndex: "createdAt",
        width: 160,
        render: (value: string) => <Typography.Text style={{ fontSize: 12 }}>{new Date(value).toLocaleString()}</Typography.Text>,
      },
      {
        title: "操作",
        width: 150,
        render: (_: unknown, row: CockpitProposalSummary) => (
          <Space size={4}>
            <Button size="small" onClick={() => void openDetail(row.id)}>
              详情
            </Button>
            {row.status === "submitted" ? (
              <Button size="small" type="primary" onClick={() => void openDetail(row.id)}>
                审批
              </Button>
            ) : null}
          </Space>
        ),
      },
    ],
    [openDetail],
  );

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      {failure ? (
        <Alert type={failure.kind === "offline" ? "warning" : "error"} showIcon message="读不到提案列表" description={failure.problems.join("\n")} />
      ) : null}
      {problems.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          message={`${problems.length} 处提案问题`}
          description={
            <Space direction="vertical" size={0}>
              {problems.slice(0, 6).map((problem) => (
                <Typography.Text key={problem} style={{ fontSize: 12 }}>{problem}</Typography.Text>
              ))}
            </Space>
          }
        />
      ) : null}

      <Card
        size="small"
        title={
          <Space>
            提案
            <Segmented
              size="small"
              value={filter}
              onChange={(value) => setFilter(value as Filter)}
              options={(["all", "submitted", "approved", "applied", "rejected"] as Filter[]).map((key) => ({
                value: key,
                label: `${FILTER_LABEL[key]} ${counts.get(key) ?? 0}`,
              }))}
            />
          </Space>
        }
        extra={
          <Button size="small" icon={<ReloadOutlined />} onClick={() => void load()} loading={loading}>
            刷新
          </Button>
        }
      >
        <Table
          size="small"
          rowKey="id"
          loading={loading}
          dataSource={filtered}
          columns={columns}
          pagination={{ pageSize: 20, hideOnSinglePage: true }}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={filter === "all" ? "还没有提案：在权限矩阵里生成一份，或让 Agent 提交" : `没有「${FILTER_LABEL[filter]}」的提案`}
              />
            ),
          }}
        />
      </Card>

      <Alert
        type="info"
        showIcon
        message="应用与回滚不在驾驶舱"
        description={
          <Space direction="vertical" size={2}>
            <Typography.Text style={{ fontSize: 12 }}>
              批准之后：<Typography.Text code>modu change apply &lt;id&gt; --target uat</Typography.Text> →
              在 UAT 实例上点得通 → <Typography.Text code>modu env promote</Typography.Text>。
            </Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              驾驶舱只评审，不写配置；详情里的命令只可复制，不可执行。
            </Typography.Text>
          </Space>
        }
      />

      <Drawer
        open={Boolean(detail)}
        width={760}
        onClose={() => setDetail(null)}
        title={detail ? detail.changeSet.title : ""}
        extra={
          detail && detail.changeSet.status === "submitted" ? (
            <Space>
              <Button
                danger
                onClick={() => {
                  setRejecting(detail.changeSet);
                  setRejectNote("");
                }}
              >
                退回
              </Button>
              <Button type="primary" onClick={() => void act(detail.changeSet, "approve")}>
                批准
              </Button>
            </Space>
          ) : null
        }
      >
        {detail ? <ChangeDetail changeSet={detail.changeSet} conflicts={detail.conflicts} /> : null}
      </Drawer>

      <Modal
        open={Boolean(rejecting)}
        title={`退回 ${rejecting?.id ?? ""}`}
        okText="确认退回"
        okButtonProps={{ danger: true, disabled: rejectNote.trim() === "" }}
        onCancel={() => setRejecting(null)}
        onOk={async () => {
          if (!rejecting) return;
          const done = await act(rejecting, "reject", rejectNote.trim());
          if (done) setRejecting(null);
        }}
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          退回原因会写进提案的 decision 与审计——三个月后要靠它回答「当时为什么否掉」。
        </Typography.Paragraph>
        <Input.TextArea
          rows={4}
          value={rejectNote}
          onChange={(event) => setRejectNote(event.target.value)}
          placeholder="例如：预算字段还没定，等财务口径确认后再提"
        />
      </Modal>
    </Space>
  );
}
