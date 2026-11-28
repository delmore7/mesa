/**
 * 审计筛选工具栏（来源 / 操作者 / 关键词 / 时间范围 / 刷新 / 导出）。
 *
 * 抽出来的原因：`index.tsx` 是编排层（page-layout.md L2，≤120 行），
 * 而这条工具栏光 JSX 就三十行，全是「控件长什么样」，不是「这页怎么组织」。
 *
 * 三个控件的行为约定（写在组件契约里，免得页面层各写一遍）：
 *   - 来源/操作者切换**立刻重查**：用户改了筛选却看到旧数据，比看到 loading 更糟；
 *   - 关键词只在回车/点搜索时生效（`Input.Search` 的语义），输入过程中不查；
 *   - 导出按钮在「没有行」时禁用：空 CSV 下载下来只会让人以为导出坏了。
 */
import type { ReactElement } from "react";
import { Button, DatePicker, Input, Select, Space } from "antd";
import { DownloadOutlined, ReloadOutlined } from "@ant-design/icons";
import type { Dayjs } from "dayjs";

import { SYSTEM_AUDIT_SOURCE_LABEL, type SystemAuditSource } from "../../../system/types.ts";

export function AuditToolbar({
  source,
  actor,
  range,
  loading,
  rowCount,
  onSourceChange,
  onActorChange,
  onRangeChange,
  onKeyword,
  onRefresh,
  onExport,
}: {
  source: SystemAuditSource | "all";
  actor: string;
  range: [Dayjs | null, Dayjs | null] | null;
  loading: boolean;
  rowCount: number;
  onSourceChange: (next: SystemAuditSource | "all") => void;
  onActorChange: (next: string) => void;
  onRangeChange: (next: [Dayjs | null, Dayjs | null] | null) => void;
  onKeyword: (keyword: string) => void;
  onRefresh: () => void;
  onExport: () => void;
}): ReactElement {
  return (
    <Space wrap>
      <Select<SystemAuditSource | "all">
        size="small"
        value={source}
        style={{ width: 120 }}
        onChange={onSourceChange}
        options={[
          { value: "all", label: "全部来源" },
          { value: "skeleton", label: SYSTEM_AUDIT_SOURCE_LABEL.skeleton },
          { value: "command", label: SYSTEM_AUDIT_SOURCE_LABEL.command },
          { value: "config", label: SYSTEM_AUDIT_SOURCE_LABEL.config },
        ]}
      />
      <Input
        size="small"
        allowClear
        value={actor}
        placeholder="操作者"
        style={{ width: 120 }}
        onChange={(event) => onActorChange(event.target.value)}
      />
      <DatePicker.RangePicker
        size="small"
        value={range}
        onChange={(value) => onRangeChange(value as [Dayjs | null, Dayjs | null] | null)}
        style={{ width: 230 }}
      />
      <Input.Search size="small" allowClear placeholder="动作 / 实体" style={{ width: 160 }} onSearch={onKeyword} />
      <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={onRefresh}>
        刷新
      </Button>
      <Button size="small" icon={<DownloadOutlined />} disabled={rowCount === 0} onClick={onExport}>
        导出 CSV
      </Button>
    </Space>
  );
}
