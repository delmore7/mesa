/**
 * 配置审计主体（P2：筛选 + 详情抽屉；从 index.tsx 拆出以守住编排层 ≤120 行）。
 *
 * 三个约束：
 *   1. **只读**：没有删除、没有改写、没有「清理旧审计」按钮。能改的审计不是审计。
 *   2. **导出在客户端生成**：不新增导出端点，权限面就不会因为一个下载链接多开一个口子。
 *   3. **筛选在服务端**：三源合并后切页，浏览器侧再筛会把「这一页没有」误读成「没有发生」。
 */
import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import { Alert, Card, Space, Typography } from "antd";
import type { Dayjs } from "dayjs";

import { useSystem } from "../../../system/store.ts";
import { systemStore } from "../../../system/store.ts";
import {
  SYSTEM_AUDIT_SOURCE_LABEL,
  type SystemAuditSource,
  type SystemAuditView,
} from "../../../system/types.ts";

import { AuditDetailDrawer } from "./AuditDetailDrawer.tsx";
import { AuditTable } from "./AuditTable.tsx";
import { AuditToolbar } from "./AuditToolbar.tsx";
import { auditCsv, downloadCsv } from "./exportCsv.ts";

const PAGE_SIZE = 200;

export function AuditBody(): ReactElement {
  const state = useSystem();
  const [entries, setEntries] = useState<SystemAuditView[]>([]);
  const [loading, setLoading] = useState(false);
  const [source, setSource] = useState<SystemAuditSource | "all">("all");
  const [keyword, setKeyword] = useState("");
  const [actor, setActor] = useState("");
  const [range, setRange] = useState<[Dayjs | null, Dayjs | null] | null>(null);
  const [detail, setDetail] = useState<SystemAuditView | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await systemStore.recentAudit(PAGE_SIZE, {
        source: source === "all" ? undefined : source,
        keyword: keyword.trim() || undefined,
        actor: actor.trim() || undefined,
        since: range?.[0]?.startOf("day").toISOString(),
        until: range?.[1]?.endOf("day").toISOString(),
      });
      setEntries(rows);
    } finally {
      setLoading(false);
    }
  }, [source, keyword, actor, range]);

  useEffect(() => {
    if (state.status !== "ready") return;
    void load();
  }, [state.status, load]);

  const summary = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of entries) counts.set(entry.source, (counts.get(entry.source) ?? 0) + 1);
    return [...counts.entries()]
      .map(([key, value]) => `${SYSTEM_AUDIT_SOURCE_LABEL[key as SystemAuditSource] ?? key} ${value}`)
      .join(" · ");
  }, [entries]);

  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      {state.iamProblems.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          message="授权文件有问题（用户/角色面已只读）"
          description={<Typography.Text type="secondary">{state.iamProblems.join("；")}</Typography.Text>}
        />
      ) : null}

      <Card
        size="small"
        title={
          <Space>
            最近 {entries.length} 条
            <Typography.Text type="secondary" style={{ fontWeight: 400 }}>
              {summary || "（没有记录）"}
            </Typography.Text>
          </Space>
        }
        extra={
          <AuditToolbar
            source={source}
            actor={actor}
            range={range}
            loading={loading}
            rowCount={entries.length}
            onSourceChange={setSource}
            onActorChange={setActor}
            onRangeChange={setRange}
            onKeyword={setKeyword}
            onRefresh={() => void load()}
            onExport={() => downloadCsv(auditCsv(entries))}
          />
        }
      >
        <AuditTable entries={entries} loading={loading} onOpen={setDetail} />
      </Card>
      <AuditDetailDrawer entry={detail} onClose={() => setDetail(null)} />
    </Space>
  );
}
