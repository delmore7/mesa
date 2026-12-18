/** 流程中心：流程库 / 待办 / 已办 / 已发起（原生工作流引擎）。 */
import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import { Alert, Button, Card, Segmented, Space, Typography, message } from "antd";

import { iamStore } from "../../iam/store.ts";
import { applyHref } from "../../router/hashRouter.tsx";
import { FlowLibrary } from "./FlowLibrary.tsx";
import { InstanceDrawer } from "./InstanceDrawer.tsx";
import { LaunchModal } from "./LaunchModal.tsx";
import { InstanceTable, TaskTable } from "./TaskList.tsx";
import {
  wfApi,
  type WfDefinitionMeta,
  type WfInstanceRow,
  type WfTaskRow,
  type WfTemplate,
} from "./api.ts";

type ViewKey = "library" | "todo" | "done" | "mine";

export function WorkflowCenterPage(): ReactElement {
  const [view, setView] = useState<ViewKey>("library");
  const [definitions, setDefinitions] = useState<WfDefinitionMeta[]>([]);
  const [templates, setTemplates] = useState<WfTemplate[]>([]);
  const [tasks, setTasks] = useState<WfTaskRow[]>([]);
  const [instances, setInstances] = useState<WfInstanceRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [launching, setLaunching] = useState<WfDefinitionMeta | null>(null);
  const [openInstance, setOpenInstance] = useState<string | null>(null);
  const me = iamStore.currentUserId() ?? "";

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [defsBody, tasksBody, instancesBody] = await Promise.all([
        wfApi<{ definitions: WfDefinitionMeta[] }>("/api/workflow/definitions?limit=200"),
        wfApi<{ tasks: WfTaskRow[] }>(`/api/workflow/tasks?assignee=${encodeURIComponent(me)}&status=all&limit=200`),
        wfApi<{ instances: WfInstanceRow[] }>("/api/workflow/instances?limit=200"),
      ]);
      setDefinitions(defsBody.definitions ?? []);
      setTasks(tasksBody.tasks ?? []);
      setInstances(instancesBody.instances ?? []);
      const templateBody = await wfApi<{ templates: WfTemplate[] }>("/api/workflow/templates").catch(() => ({ templates: [] }));
      setTemplates(templateBody.templates ?? []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [me]);

  useEffect(() => {
    void load();
  }, [load]);

  const todoTasks = useMemo(() => tasks.filter((task) => task.status === "pending"), [tasks]);
  const doneTasks = useMemo(() => tasks.filter((task) => task.status !== "pending" && task.status !== "waiting"), [tasks]);
  const myInstances = useMemo(() => instances.filter((item) => !item.initiator || item.initiator === me), [instances, me]);

  const definitionName = useCallback(
    (key: string) => definitions.find((item) => item.key === key)?.name ?? key,
    [definitions],
  );
  const userLabel = useCallback((id: string) => {
    const user = iamStore.userById(id);
    return user ? user.nickname || user.username : id;
  }, []);

  const instantiate = useCallback(
    async (template: WfTemplate): Promise<void> => {
      if (!template.definition) return;
      try {
        await wfApi("/api/workflow/definitions", {
          method: "POST",
          body: JSON.stringify({ definition: template.definition, status: "published" }),
        });
        message.success(`已从模板创建并发布：${template.definition.name}`);
        await load();
      } catch (cause) {
        message.error(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [load],
  );

  const publish = useCallback(
    async (meta: WfDefinitionMeta): Promise<void> => {
      try {
        await wfApi(
          `/api/workflow/definitions/${encodeURIComponent(meta.key)}/${encodeURIComponent(meta.version)}/publish`,
          { method: "POST" },
        );
        message.success(`已发布 ${meta.name} v${meta.version}`);
        await load();
      } catch (cause) {
        message.error(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [load],
  );

  return (
    <div style={{ maxWidth: 1180, margin: "0 auto", padding: "4px 4px 32px" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12, marginBottom: 14 }}>
        <div>
          <Typography.Title level={4} style={{ margin: 0 }}>流程中心</Typography.Title>
          <Typography.Text type="secondary">流程库、待办审批与流程设计（MESA 原生工作流引擎）</Typography.Text>
        </div>
        <span style={{ flex: 1 }} />
        <Button onClick={() => void load()} loading={loading}>刷新</Button>
      </div>

      <Segmented<ViewKey>
        block
        value={view}
        onChange={(value) => setView(value)}
        options={[
          { label: `流程库（${definitions.filter((item) => item.status === "published").length}）`, value: "library" },
          { label: `待办（${todoTasks.length}）`, value: "todo" },
          { label: `已办（${doneTasks.length}）`, value: "done" },
          { label: `已发起（${myInstances.length}）`, value: "mine" },
        ]}
        style={{ marginBottom: 16 }}
      />

      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          message="流程中心加载失败"
          description={
            <Space direction="vertical">
              <span>{error}</span>
              <Space wrap>
                <Button size="small" onClick={() => void load()}>重试</Button>
                <Button size="small" onClick={() => applyHref("/pages/approvals")}>打开审批收件箱</Button>
              </Space>
            </Space>
          }
        />
      ) : null}

      {view === "library" ? (
        <FlowLibrary
          definitions={definitions}
          templates={templates}
          loading={loading}
          onLaunch={(meta) => setLaunching(meta)}
          onPublish={(meta) => void publish(meta)}
          onInstantiate={(template) => void instantiate(template)}
        />
      ) : null}

      {view === "todo" ? (
        <Card size="small">
          <TaskTable
            rows={todoTasks}
            loading={loading}
            emptyText="当前没有待办审批"
            definitionName={definitionName}
            userLabel={userLabel}
            onOpen={setOpenInstance}
          />
        </Card>
      ) : null}

      {view === "done" ? (
        <Card size="small">
          <TaskTable
            rows={doneTasks}
            loading={loading}
            emptyText="还没有已办记录"
            showStatus
            definitionName={definitionName}
            userLabel={userLabel}
            onOpen={setOpenInstance}
          />
        </Card>
      ) : null}

      {view === "mine" ? (
        <Card size="small">
          <InstanceTable
            rows={myInstances}
            loading={loading}
            emptyText="你还没有发起过流程"
            definitionName={definitionName}
            userLabel={userLabel}
            onOpen={setOpenInstance}
          />
        </Card>
      ) : null}

      <LaunchModal
        open={Boolean(launching)}
        meta={launching}
        onCancel={() => setLaunching(null)}
        onStarted={(instanceId) => {
          setLaunching(null);
          setView("mine");
          setOpenInstance(instanceId);
          void load();
        }}
      />

      <InstanceDrawer
        instanceId={openInstance}
        onClose={() => setOpenInstance(null)}
        onChanged={() => void load()}
      />
    </div>
  );
}
