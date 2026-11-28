/**
 * 权限矩阵（驾驶舱第六面）：默认只读，勾选即产出**提案**（R3 C1）。
 *
 * 为什么勾选不直接落 `iam.json`：驾驶舱不写配置（§5.4 表 + §6.1 硬约束 2）。
 * 勾选的结果是一份 ChangeSet（`kind: "iam"`，`target: .modu/iam.json`），
 * 审批后用 `modu change apply` 落盘——真实的校验（引用完整性 + 超管兜底）在应用器里跑。
 *
 * 矩阵的形状由服务端装配（`modu-server/src/cockpitMatrix.ts`），这一面只做三件事：
 *   1. **三类对象分组摆开**（AGENTS.md 2.3 v2.6①）：页面可见性 / 数据资源动作
 *      （read 与 update 分格）/ 平台管理页动作。混成「页面 × 动作」一张表会把
 *      两类语义不同的东西假装成一类（体检 P1 #12 说的「矩阵降维」就是这个）。
 *   2. **每格带数据范围**（v2.7）：格子的值不是布尔，而是「授予 + 五档 dataScope +
 *      custom 的组织」，全部读自 `iam.json` 的 `rolePermissions`（矩阵是视图，不是第二套存储）。
 *   3. **不可执行的格不放开**（v2.6②）：资源的 `update` 格在项目没开写通道时禁用并写清为什么——
 *      「勾了却没生效」比「不让勾」难查得多。
 *
 * 装配候选文件的逻辑不在这里：`permissionGrants.ts`（纯函数，`verify:changeset` 直接调它跑断言）。
 */
import { useMemo, useState, type ReactElement } from "react";
import { Alert, App as AntdApp, Button, Card, Checkbox, Input, Modal, Space, Table, Tag, Tooltip, Typography } from "antd";

import type { CockpitMatrixRow, CockpitPermissions, CockpitSnapshot } from "../../cockpit/types.ts";
import type { ChangeSet } from "../../proposal/changeSet.ts";
import { SCOPE_LABEL, SUPER_ADMIN_CODE } from "../../iam/model.ts";
import { isFailure, submitChange } from "./api.ts";
import { buildCandidateIam, cellLock, cellState, editKey, submitProblems, withCellEdit, type MatrixEdits } from "./permissionGrants.ts";
import { ScopeEditor } from "./permissionScopeEditor.tsx";

const GROUPS: Array<{ kind: CockpitMatrixRow["kind"]; title: string; note: string }> = [
  { kind: "page", title: "① 页面可见性", note: "客体是页面：没有这一档，那页对所有人不可见（可编排的授权）" },
  {
    kind: "resource",
    title: "② 数据资源动作",
    note: "客体是资源 `<schema>.<table>`：查看与编辑分格（能看 ≠ 能改，铁律 2）；不生成 delete 码",
  },
  {
    kind: "config",
    title: "③ 平台管理页动作",
    note: "用户/角色/菜单/字典/审计五页：可授权、不可编排（骨架 React 实现，不在页面树里）",
  },
];

export function PermissionsFace({ snapshot, onSubmitted }: { snapshot: CockpitSnapshot; onSubmitted?: () => void }): ReactElement {
  const { message, modal } = AntdApp.useApp();
  const permissions = snapshot.permissions;
  const roles = permissions.roles;
  /** 只存被碰过的格子：撤销 = 删掉这条编辑，而不是「再写一份相反的值」（基线只有一份） */
  const [edits, setEdits] = useState<MatrixEdits>(new Map());
  const [title, setTitle] = useState("权限矩阵调整");
  const [submitting, setSubmitting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [editing, setEditing] = useState<{ permission: string; roleId: string } | null>(null);

  const touched = useMemo(() => new Set([...edits.values()].map((edit) => edit.permission)), [edits]);
  const candidate = useMemo(() => buildCandidateIam(permissions, edits), [permissions, edits]);

  const columns = useMemo(
    () => [
      {
        title: "权限码 / 客体",
        dataIndex: "permission",
        width: 300,
        render: (_: unknown, row: CockpitMatrixRow) => (
          <Space direction="vertical" size={0}>
            <Typography.Text code style={{ fontSize: 12 }}>
              {row.permission}
            </Typography.Text>
            <Space size={4} wrap>
              <Typography.Text style={{ fontSize: 12 }}>{row.label}</Typography.Text>
              {!row.orchestratable ? (
                <Tooltip title="数据资源 / 平台管理页：可授权、不可编排（不在页面树里，没有编排入口）">
                  <Tag>不可编排</Tag>
                </Tooltip>
              ) : null}
              {row.action === "update" && row.writable === false ? (
                <Tooltip title={row.writeHint ?? "写通道未开：这一格勾了也不会生效"}>
                  <Tag color="orange">写通道未开</Tag>
                </Tooltip>
              ) : null}
              {touched.has(row.permission) ? <Tag color="blue">已改</Tag> : null}
            </Space>
          </Space>
        ),
      },
      ...roles.map((role) => ({
        title: (
          <Tooltip
            title={
              role.code === SUPER_ADMIN_CODE
                ? "超管按角色 code 判定，恒有全部权限：勾选不改变它"
                : `code: ${role.code} · 已授予 ${permissions.rows.filter((row) => row.roles[role.id]?.granted).length} 格`
            }
          >
            <span>
              {role.name}
              {role.code === SUPER_ADMIN_CODE ? <Tag style={{ marginLeft: 4 }}>兜底</Tag> : null}
            </span>
          </Tooltip>
        ),
        key: role.id,
        width: 152,
        align: "center" as const,
        render: (_: unknown, row: CockpitMatrixRow) => (
          <MatrixCell
            row={row}
            roleId={role.id}
            roleCode={role.code}
            permissions={permissions}
            edits={edits}
            onToggle={() => {
              const current = cellState(row, role.id, edits);
              setEdits(withCellEdit(edits, row, { ...current, granted: !current.granted }));
            }}
            onOpenScope={() => setEditing({ permission: row.permission, roleId: role.id })}
          />
        ),
      })),
    ],
    // MatrixCell 与 withCellEdit 都读 edits，所以 edits 必须在依赖里
    [roles, edits, permissions, touched], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const editingRow = editing ? permissions.rows.find((row) => row.permission === editing.permission) : undefined;

  const submit = async (): Promise<void> => {
    const problems = submitProblems(permissions, edits);
    if (problems.length > 0) {
      modal.warning({ title: "还不能提交", content: problems.join("\n"), width: 620 });
      return;
    }
    const stamped = new Date();
    const id = `cs-${stamped.toISOString().slice(0, 10).replace(/-/g, "")}-perm-${stamped.toISOString().slice(11, 19).replace(/:/g, "")}`;
    const changeSet: ChangeSet = {
      version: 1,
      id,
      title: title.trim() || "权限矩阵调整",
      author: { kind: "human", id: "cockpit-local" },
      createdAt: stamped.toISOString(),
      status: "submitted",
      items: [
        {
          kind: "iam",
          target: ".modu/iam.json",
          beforeHash: permissions.iamHash,
          after: candidate.iam,
          diff: candidate.lines.join("\n"),
        },
      ],
    };
    setSubmitting(true);
    const result = await submitChange(changeSet);
    setSubmitting(false);
    setConfirming(false);
    if (isFailure(result)) {
      modal.error({ title: "提案没提交成功", content: result.problems.join("\n"), width: 680 });
      return;
    }
    message.success(`提案已提交：${id}（去「变更评审」审批）`);
    if (result.conflicts.length > 0) {
      modal.warning({
        title: "提交了，但同一目标上还有未应用的提案",
        content: result.conflicts
          .map(
            (conflict) =>
              `${conflict.target} ← 还有 ${conflict.with.join("、")}${conflict.overwrite ? "（覆盖式目标：两份互斥，后应用的那份必须把前一份的改动重进来）" : ""}`,
          )
          .join("\n"),
        width: 620,
      });
    }
    setEdits(new Map());
    onSubmitted?.();
  };

  return (
    <Space direction="vertical" size={12} style={{ width: "100%", paddingTop: 8 }}>
      {permissions.problems.length > 0 ? (
        <Alert type="error" showIcon message={`${permissions.problems.length} 处权限文件问题`} description={permissions.problems.join("；")} />
      ) : null}
      {permissions.warnings.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          message={`${permissions.warnings.length} 条覆盖告警`}
          description={
            <Space direction="vertical" size={0}>
              {permissions.warnings.map((warning) => (
                <Typography.Text key={warning} style={{ fontSize: 12 }}>
                  {warning}
                </Typography.Text>
              ))}
            </Space>
          }
        />
      ) : null}
      {permissions.authNote ? (
        <Alert
          type="info"
          showIcon
          message={`项目 auth=${permissions.authMode}：${permissions.authNote}`}
          description="数据范围选择器已禁用（改了也不会下推）。要按组织收窄，先把 project.json 的 auth 设成 org。"
        />
      ) : null}

      <Card
        size="small"
        title={`矩阵：${permissions.rows.length} 个权限码 × ${roles.length} 个角色（每格 = 授予 + 数据范围）`}
        extra={
          <Space>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {edits.size === 0 ? "没有改动" : `${edits.size} 格改动`}
            </Typography.Text>
            <Button size="small" disabled={edits.size === 0} onClick={() => setEdits(new Map())}>
              撤销改动
            </Button>
            <Button size="small" type="primary" disabled={edits.size === 0} loading={submitting} onClick={() => setConfirming(true)}>
              生成提案
            </Button>
          </Space>
        }
      >
        {GROUPS.map((group) => {
          const rows = permissions.rows.filter((row) => row.kind === group.kind);
          if (rows.length === 0) {
            return (
              <Typography.Paragraph key={group.kind} type="secondary" style={{ fontSize: 12, margin: "8px 0" }}>
                {group.title}：项目里暂时没有这类对象（{group.note}）
              </Typography.Paragraph>
            );
          }
          return (
            <div key={group.kind} style={{ marginBottom: 12 }}>
              <Typography.Text strong style={{ fontSize: 13 }}>
                {group.title}
              </Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
                {group.note}
              </Typography.Text>
              <Table size="small" rowKey="permission" pagination={false} scroll={{ x: 900 }} dataSource={rows} columns={columns} />
            </div>
          );
        })}
      </Card>

      <Alert
        type="info"
        showIcon
        message="勾选产出的是提案，不是配置"
        description="提交后去「变更评审」批准，再由 modu change apply <id> --target uat 落盘。提案里每条授予都带 dataScope（原本隐式的缺省会被写成显式），真实校验（引用完整性、超管兜底、范围档位）在应用器里跑，这里只做能提前发现的那几项。"
      />

      <Modal
        open={confirming}
        title="生成权限变更提案"
        okText="提交提案"
        confirmLoading={submitting}
        onCancel={() => setConfirming(false)}
        onOk={() => void submit()}
      >
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <Input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="提案标题" />
          <Card size="small">
            <Space direction="vertical" size={2}>
              {candidate.lines.length === 0 ? (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  没有净改动（勾回原样等于没改）
                </Typography.Text>
              ) : (
                candidate.lines.map((line) => (
                  <Typography.Text key={line} style={{ fontSize: 12 }}>
                    {line}
                  </Typography.Text>
                ))
              )}
            </Space>
          </Card>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            target：.modu/iam.json · beforeHash：{permissions.iamHash ? `${permissions.iamHash.slice(0, 20)}…` : "（缺失）"} ·
            覆盖式目标：整份替换，没被勾的条目原样带回
          </Typography.Text>
        </Space>
      </Modal>

      {editing && editingRow ? (
        <ScopeEditor
          key={`${editing.roleId}|${editingRow.permission}`}
          permissions={permissions}
          row={editingRow}
          roleId={editing.roleId}
          state={cellState(editingRow, editing.roleId, edits)}
          lock={cellLock(editingRow, editing.roleId, roles.find((role) => role.id === editing.roleId)?.code ?? "")}
          onApply={(next) => setEdits(withCellEdit(edits, editingRow, next))}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </Space>
  );
}

/**
 * 一格 = 复选框（授予）+ 范围标签（点开编辑器）。
 *
 * `＊` 有两种含义、必须分开显示：被通配 `*` 覆盖的格子标「通配＊」（没有逐条语义）；
 * 已授予但 `iam.json` 里没写 dataScope 的格子标「档位＊」（运行时缺省）。
 * 契约里「没有档位」与「tenant」是两件事（见 cockpit/types.ts 的 CockpitMatrixCell），
 * 页面上把它们混成一个显示值，就等于替项目编了一条它没配过的设置。
 */
function MatrixCell({
  row,
  roleId,
  roleCode,
  permissions,
  edits,
  onToggle,
  onOpenScope,
}: {
  row: CockpitMatrixRow;
  roleId: string;
  roleCode: string;
  permissions: CockpitPermissions;
  edits: MatrixEdits;
  onToggle: () => void;
  onOpenScope: () => void;
}): ReactElement {
  const state = cellState(row, roleId, edits);
  const lock = cellLock(row, roleId, roleCode);
  const cell = row.roles[roleId];
  const implicit = !edits.has(editKey(roleId, row.permission)) && !cell?.dataScope;
  const scopeEditable = !lock && Boolean(permissions.iam) && permissions.authMode === "org";

  return (
    <Space direction="vertical" size={0} align="center">
      <Checkbox
        checked={state.granted}
        disabled={Boolean(lock) || !permissions.iam}
        onChange={onToggle}
        title={lock ?? (state.granted ? "已授予" : "未授予")}
      />
      {state.granted ? (
        scopeEditable ? (
          <Button type="link" size="small" style={{ fontSize: 11, height: 18, padding: 0 }} onClick={onOpenScope}>
            {SCOPE_LABEL[state.dataScope]}
            {implicit ? "＊" : ""}
          </Button>
        ) : (
          <Tooltip title={lock ?? permissions.authNote ?? ""}>
            <Tag style={{ fontSize: 11, marginInlineEnd: 0 }}>
              {cell?.wildcard ? "通配＊" : `${SCOPE_LABEL[state.dataScope]}${implicit ? "＊" : ""}`}
            </Tag>
          </Tooltip>
        )
      ) : null}
    </Space>
  );
}

