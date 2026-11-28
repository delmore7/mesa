/**
 * 矩阵格子的「数据范围」编辑器（AGENTS.md 2.3 v2.7：范围挂「角色 × 权限码」）。
 *
 * 为什么做成弹窗而不是在每格里摆两个下拉：一列要放五个角色，每格再叠
 * 「档位 + 组织多选」会把表格撑成没人能读的宽度；而**改范围是低频动作**
 * （勾授予才是高频），低频动作值得一次点击换来表格的可读性。
 *
 * 弹窗内部是**草稿**：点「应用」才写回矩阵的编辑集，取消不留痕——
 * 否则关掉一个看到一半的范围选择器，表格里的差异计数已经变了，而人以为没改。
 *
 * 两条纪律：
 *   1. `auth` 非 `org` 时档位选择器禁用并说明为什么（studio-cockpit.md §4.4）——
 *      摆一个不会生效的档位选择器，比不摆更糟：人会以为范围收窄了。
 *   2. `custom` 的组织候选只来自 `permissions.orgs`（= iam.json 的 orgs），
 *      不自造一份组织树（矩阵是视图，不是第二套存储）。
 */
import { useMemo, useState, type ReactElement } from "react";
import { Alert, Modal, Select, Space, Tag, Typography } from "antd";

import type { CockpitDataScope, CockpitMatrixRow, CockpitPermissions } from "../../cockpit/types.ts";
import { DATA_SCOPES, SCOPE_LABEL } from "../../iam/model.ts";
import type { MatrixGrantEdit } from "./permissionGrants.ts";

export interface ScopeEditorProps {
  permissions: CockpitPermissions;
  row: CockpitMatrixRow;
  roleId: string;
  /** 这一格的当前状态（矩阵基线 + 已有编辑）：作为草稿初值 */
  state: MatrixGrantEdit;
  /** 锁定理由（`cellLock()` 的结果）；有值就只能看不能改 */
  lock?: string;
  onApply: (next: MatrixGrantEdit) => void;
  onClose: () => void;
}

export function ScopeEditor({ permissions, row, roleId, state, lock, onApply, onClose }: ScopeEditorProps): ReactElement {
  const [draft, setDraft] = useState<MatrixGrantEdit>(state);
  const role = permissions.roles.find((item) => item.id === roleId);
  // 通配/超管/未开写通道（lock）与 auth 非 org 三档下都不许改范围：前者勾了也没逐条语义，后者改了也不下推
  const scopeDisabled = Boolean(lock) || permissions.authMode !== "org";
  const orgOptions = useMemo(() => permissions.orgs.map((org) => ({ value: org.id, label: org.name })), [permissions.orgs]);

  return (
    <Modal
      open
      title={`数据范围 · ${role?.name ?? roleId}`}
      okText="应用到这一格"
      cancelText="取消"
      onCancel={onClose}
      onOk={() => onApply(draft)}
      okButtonProps={{ disabled: scopeDisabled }}
    >
      <Space direction="vertical" size={12} style={{ width: "100%" }}>
        <div>
          <Typography.Text code style={{ fontSize: 12 }}>
            {row.permission}
          </Typography.Text>
          <br />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {row.label} · {row.kind === "page" ? "页面可见性" : row.kind === "resource" ? `数据资源 ${row.action}` : `平台管理页 ${row.action}`}
          </Typography.Text>
        </div>

        {lock ? <Alert type="warning" showIcon message="这一格不可改" description={lock} /> : null}
        {!lock && permissions.authNote ? <Alert type="info" showIcon message="当前 auth 档下数据范围不生效" description={permissions.authNote} /> : null}

        <div>
          <Typography.Text style={{ fontSize: 12 }}>授予范围（五档，下推到数据行；铁律 7）</Typography.Text>
          <Select
            style={{ width: "100%", marginTop: 6 }}
            disabled={scopeDisabled}
            value={draft.dataScope}
            onChange={(value: CockpitDataScope) =>
              setDraft({ ...draft, dataScope: value, scopeOrgIds: value === "custom" ? draft.scopeOrgIds : [] })
            }
            options={DATA_SCOPES.map((scope) => ({ value: scope, label: SCOPE_LABEL[scope] }))}
          />
        </div>

        {draft.dataScope === "custom" ? (
          <div>
            <Typography.Text style={{ fontSize: 12 }}>自定义组织（一个都不选 = 提案会被校验拒绝）</Typography.Text>
            <Select
              mode="multiple"
              style={{ width: "100%", marginTop: 6 }}
              disabled={scopeDisabled}
              value={draft.scopeOrgIds}
              onChange={(value: string[]) => setDraft({ ...draft, scopeOrgIds: value })}
              options={orgOptions}
              placeholder={permissions.orgs.length > 0 ? "选择组织" : "iam.json 的 orgs 里还没有组织"}
              maxTagCount={6}
            />
            {permissions.orgs.length === 0 ? (
              <Typography.Text type="danger" style={{ fontSize: 12 }}>
                项目里还没有组织：先把组织建出来（标准管理页或 CLI），再来勾「自定义组织」
              </Typography.Text>
            ) : null}
          </div>
        ) : null}

        <Space size={4}>
          <Tag color={draft.granted ? "green" : "default"}>{draft.granted ? "已授予" : "未授予"}</Tag>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {draft.granted ? `写入提案：{ permissionCode: "${row.permission}", dataScope: "${draft.dataScope}"${draft.dataScope === "custom" ? ", scopeOrgIds: […]" : ""} }` : "这一格没勾：勾了复选框才会落进候选 iam.json"}
          </Typography.Text>
        </Space>
      </Space>
    </Modal>
  );
}
