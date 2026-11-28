/** 有界页面设计器外壳：结构树 / workbench 预览 / 属性与物料面板。 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Alert, App as AntdApp, Button, Card, Divider, Input, Space, Spin, Tag, Typography } from "antd";
import { ArrowLeftOutlined, ReloadOutlined, SaveOutlined, UndoOutlined } from "@ant-design/icons";

import type { CockpitSnapshot } from "../../../cockpit/types.ts";
import { CREATE_DRAFT_ID } from "./createMode.ts";
import { MaterialPanel } from "./MaterialPanel.tsx";
import { PropertyPanel } from "./PropertyPanel.tsx";
import { StructureTree } from "./StructureTree.tsx";
import { buildPreviewUrl, workbenchOriginOf } from "./preview.ts";
import { useDesigner } from "./useDesigner.ts";

const ID_STATUS_TAG: Record<string, { color: string; label: string }> = {
  invalid: { color: "default", label: "id 未定" },
  checking: { color: "processing", label: "检查中" },
  available: { color: "green", label: "id 可用" },
  taken: { color: "red", label: "id 已占用" },
  error: { color: "orange", label: "查重失败" },
};

export function Designer({ pageId, snapshot }: { pageId: string; snapshot: CockpitSnapshot }): ReactElement {
  const { message, modal } = AntdApp.useApp();
  const designer = useDesigner(pageId);
  const [ready, setReady] = useState(false);
  const [iframeKey, setIframeKey] = useState(0);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const workbenchUrl = snapshot.overview.project.workbenchUrl;
  const workbenchOrigin = workbenchOriginOf(workbenchUrl);
  const previewUrl = useMemo(
    () =>
      workbenchUrl
        // 新建页面：草稿 id 还没定，预览用 `+draft` 通配标记（宿主接受任意 spec.id）。
        ? buildPreviewUrl(workbenchUrl, designer.createMode ? CREATE_DRAFT_ID : pageId, window.location.origin)
        : undefined,
    [workbenchUrl, pageId, designer.createMode],
  );

  useEffect(() => {
    if (!workbenchOrigin) return;
    const onMessage = (event: MessageEvent): void => {
      if (event.origin !== workbenchOrigin) return;
      const data = event.data as { type?: unknown } | null;
      if (data?.type !== "modu:preview-ready") return;
      setReady(true);
      // 握手可能早于 iframe 的 onLoad（后者会把 ready 置 false）；这里立即补发一次，
      // 不依赖 React 状态更新的时序，避免刷新后预览停在「等待草稿」。
      if (designer.draft) {
        iframeRef.current?.contentWindow?.postMessage(
          { type: "modu:preview-spec", spec: designer.draft },
          workbenchOrigin,
        );
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [workbenchOrigin, designer.draft]);

  useEffect(() => {
    if (!ready || !workbenchOrigin || !designer.draft) return;
    iframeRef.current?.contentWindow?.postMessage({ type: "modu:preview-spec", spec: designer.draft }, workbenchOrigin);
  }, [ready, workbenchOrigin, designer.draft]);

  if (designer.loading) {
    return (
      <div style={{ padding: 48, textAlign: "center" }}>
        <Spin tip="读取页面与物料目录…" />
      </div>
    );
  }
  if (designer.error || !designer.draft) {
    return (
      <Space direction="vertical" size={12} style={{ width: "100%" }}>
        <Alert type="error" showIcon message="页面设计器打不开" description={designer.error ?? "页面草稿为空"} />
        <Button icon={<ArrowLeftOutlined />} onClick={() => { window.location.hash = "#/pages"; }}>
          返回页面树
        </Button>
      </Space>
    );
  }

  const submit = async (): Promise<void> => {
    const result = await designer.submit();
    if (!result.ok) {
      modal.error({ title: "提案没提交成功", content: result.problems.join("\n"), width: 640 });
      return;
    }
    message.success(`页面草案已提交：${result.id}（去「变更评审」审批）`);
    if (result.conflicts.length > 0) {
      // 不拦提交（同目标两份提案是正常协作），但「都批了也只能活一份」必须在提交当场说出来
      modal.warning({
        title: "同一目标上还有未应用的提案",
        content: result.conflicts
          .map(
            (conflict) =>
              `${conflict.target} ← ${conflict.with.join("、")}${
                conflict.overwrite ? "（覆盖式目标：整文件互斥，后应用的要把前一份的改动重进来）" : ""
              }`,
          )
          .join("\n"),
        width: 620,
      });
    }
    window.location.hash = "#/changes";
  };

  const selected = designer.selectedId ? designer.draft.elements[designer.selectedId] : undefined;
  const selectedMaterial = designer.catalog?.materials.find((item) => item.name === selected?.type);
  const canAddChild = !selectedMaterial || (selectedMaterial.slots ?? []).some((slot) => slot.name === "default");
  const frameHeight = "calc(100vh - 240px)";
  const submitBlocked = !designer.dirty || designer.errors.length > 0 || (designer.createMode && designer.idStatus !== "available");

  return (
    <Space direction="vertical" size={10} style={{ width: "100%" }}>
      <Space wrap align="center" style={{ justifyContent: "space-between", width: "100%" }}>
        <Space wrap align="center">
          <Button size="small" icon={<ArrowLeftOutlined />} onClick={() => { window.location.hash = "#/pages"; }}>
            页面树
          </Button>
          <span className="modu-display" style={{ fontSize: 20, fontWeight: 650 }}>{designer.draft.title}</span>
          {designer.createMode ? (
            <Tag color="cyan">新建页面</Tag>
          ) : (
            <Typography.Text code style={{ fontSize: 11 }}>{pageId}</Typography.Text>
          )}
          {designer.dirty ? <Tag color="orange">未提交草稿</Tag> : <Tag>未改动</Tag>}
          {designer.errors.length > 0 ? <Tag color="red">{designer.errors.length} 处校验错误</Tag> : null}
        </Space>
        <Space size={6}>
          <Button size="small" icon={<ReloadOutlined />} onClick={() => { setReady(false); setIframeKey((value) => value + 1); }}>
            刷新预览
          </Button>
          <Button size="small" icon={<UndoOutlined />} disabled={!designer.dirty} onClick={designer.reset}>
            重置
          </Button>
          <Button
            size="small"
            type="primary"
            icon={<SaveOutlined />}
            disabled={submitBlocked}
            onClick={() => void submit()}
          >
            提交提案
          </Button>
        </Space>
      </Space>

      {designer.createMode ? (
        <Card size="small" title="新页面 id">
          <Space direction="vertical" size={4} style={{ width: "100%" }}>
            <Space wrap align="center">
              <Input
                style={{ width: 260 }}
                placeholder="如 customer-list"
                value={designer.pageIdInput}
                onChange={(event) => designer.setPageIdInput(event.target.value)}
                status={designer.idStatus === "taken" || designer.idStatus === "invalid" ? "error" : undefined}
                allowClear
              />
              <Tag color={ID_STATUS_TAG[designer.idStatus]?.color}>{ID_STATUS_TAG[designer.idStatus]?.label}</Tag>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                提交后落到 <Typography.Text code>{designer.pageIdInput ? `.modu/specs/${designer.pageIdInput}.json` : ".modu/specs/<id>.json"}</Typography.Text>
              </Typography.Text>
            </Space>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>{designer.idMessage}</Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              提案批准并应用后，新页面暂不会出现在工作台菜单——挂菜单走既有通道（MCP menu_replace 或手改 menus.json + modu check），总览会提示未挂菜单。
            </Typography.Text>
          </Space>
        </Card>
      ) : null}

      {designer.errors.length > 0 ? (
        <Alert
          type="error"
          showIcon
          message={`草稿有 ${designer.errors.length} 处校验错误，提交会被拒`}
          description={
            <Space direction="vertical" size={0}>
              {designer.errors.slice(0, 6).map((error) => (
                <Typography.Text key={error} style={{ fontSize: 12 }}>{error}</Typography.Text>
              ))}
            </Space>
          }
        />
      ) : null}

      {!workbenchUrl ? (
        <Alert
          type="warning"
          showIcon
          message="没有配置业务端地址，无法实时预览"
          description="启动 cockpit 时加 --workbench <hub 地址>（或设置 MODU_WORKBENCH_URL），仍可编辑并提交提案。"
        />
      ) : null}

      <div style={{ display: "flex", gap: 12, alignItems: "stretch" }}>
        <Card size="small" title="结构" style={{ width: 260, flex: "0 0 260px" }}>
          <div style={{ maxHeight: frameHeight, overflow: "auto" }}>
            <StructureTree spec={designer.draft} selectedId={designer.selectedId} onSelect={designer.select} />
          </div>
        </Card>

        <Card
          size="small"
          title="预览"
          extra={<Typography.Text type="secondary" style={{ fontSize: 11 }}>workbench 渲染 · 草稿不落盘</Typography.Text>}
          style={{ flex: 1, minWidth: 0 }}
          styles={{ body: { padding: 8 } }}
        >
          {previewUrl ? (
            <iframe
              key={iframeKey}
              ref={iframeRef}
              title="页面预览"
              src={previewUrl}
              onLoad={() => setReady(false)}
              style={{ width: "100%", height: frameHeight, border: "1px solid var(--modu-border)", borderRadius: 8, background: "#fff" }}
            />
          ) : (
            <div style={{ height: frameHeight, display: "grid", placeItems: "center", color: "var(--modu-text-tertiary)" }}>
              <Typography.Text type="secondary">没有业务端地址，预览不可用</Typography.Text>
            </div>
          )}
        </Card>

        <Card size="small" title="属性" style={{ width: 360, flex: "0 0 360px" }}>
          <div style={{ maxHeight: frameHeight, overflow: "auto", paddingRight: 4 }}>
            <PropertyPanel
              spec={designer.draft}
              catalog={designer.catalog}
              selectedId={designer.selectedId}
              onSelect={designer.select}
              onTop={designer.setTop}
              onProp={designer.setProp}
              onMove={designer.moveSelected}
              onDelete={designer.deleteSelected}
            />
            <Divider style={{ margin: "12px 0" }} />
            <Typography.Text strong style={{ fontSize: 12 }}>物料</Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 11, display: "block", marginBottom: 6 }}>
              {canAddChild
                ? "添加到选中元素（未选中则加到根）"
                : "当前元素没有默认插槽，不能加子元素；先选中容器（如根 Stack）"}
            </Typography.Text>
            <MaterialPanel catalog={designer.catalog} disabled={!selected || !canAddChild} onAdd={designer.addChild} />
          </div>
        </Card>
      </div>
    </Space>
  );
}
