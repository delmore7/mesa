/**
 * 驾驶舱页面设计器的预览宿主（workbench 侧，P1 2026-11-04；B2 2026-11-05 升级数据模式）。
 *
 * 边界：
 *   - 只接受来自 `previewOrigin` 的 `postMessage` 草稿；origin 必须完全一致且是本机回环；
 *   - 草稿只进内存，不写 `.modu/specs`、不发命令、不执行写动作；
 *   - B2：项目配置与数据走**只读**通道（`GET /__modu/config` + 数据通道 GET），无凭据不登录、
 *     命令通道不接（命令可能写库，预览绝不执行）、写动作照旧全拒；
 *   - cockpit 不装载低码运行时，预览借 workbench 的真实 `SpecRenderer` 完成。
 *
 * 这是设计器能"所见即所得"又不违反端划分的关键：渲染器留在 workbench，草稿从 cockpit 来。
 */
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { Alert, Card, Space, Spin, Tag, Typography } from "antd";

import { validateSpec } from "../../spec/catalog.ts";
import { SpecErrors, SpecRenderer } from "../../spec/renderer.tsx";
import { isPageSpecV2, type PageSpecV2 } from "../../spec/types.ts";
import { CREATE_DRAFT_ID } from "../cockpit/design/createMode.ts";
// 物料实现注册（workbench 产物本来就有；预览需要同一套实现）
import "../../spec/materials/index.ts";
import "../materials/refineMaterials.tsx";

interface PreviewMessage {
  type?: unknown;
  spec?: unknown;
}

/**
 * 预览数据模式（B2）：由入口 bootstrap 判定，宿主只负责明示——
 *   - live：项目配置已水合、serve 认证关闭，取数走真实 provider（只发 GET）；
 *   - blocked：有数据源但通道未就绪（未连 serve 或需登录；预览不登录、不带凭据）；
 *   - empty：没有可用数据源（或配置拉取失败），仅布局与文案。
 */
export type PreviewDataMode = "live" | "blocked" | "empty";

const DATA_MODE_TAG: Record<PreviewDataMode, { color: string; label: string; hint: string }> = {
  live: { color: "green", label: "实时数据", hint: "取数走 serve 的只读数据通道；命令动作在预览中不执行。" },
  blocked: {
    color: "orange",
    label: "数据通道未就绪",
    hint: "未连接 serve 或数据通道需登录（预览不登录、不带凭据）；当前仅布局与文案。",
  },
  empty: { color: "default", label: "空数据（仅布局）", hint: "未取得项目数据源配置；当前仅布局与文案。" },
};

function loopbackOrigin(value: string | null): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname)) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export function PreviewHost({ id, dataMode = "empty" }: { id: string; dataMode?: PreviewDataMode }): ReactElement {
  const [draft, setDraft] = useState<PageSpecV2 | null>(null);
  const allowedOrigin = useMemo(() => {
    const search = new URLSearchParams(window.location.search);
    return loopbackOrigin(search.get("previewOrigin"));
  }, []);

  useEffect(() => {
    if (!allowedOrigin) return;
    const parent = window.parent;
    if (parent === window) return;

    // 握手：iframe 每次加载后告诉驾驶舱"可以发草稿了"
    parent.postMessage({ type: "modu:preview-ready" }, allowedOrigin);

    const onMessage = (event: MessageEvent<PreviewMessage>): void => {
      if (event.origin !== allowedOrigin) return;
      if (event.source !== parent) return;
      const data = event.data;
      if (!data || data.type !== "modu:preview-spec") return;
      if (!isPageSpecV2(data.spec)) return;
      // 新建页面（B2）：`+draft` 是通配标记——草稿 id 还没定，接受任意 spec.id。
      if (id !== CREATE_DRAFT_ID && data.spec.id !== id) return;
      setDraft(data.spec);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [allowedOrigin, id]);

  if (!allowedOrigin) {
    return (
      <Alert
        type="error"
        showIcon
        message="预览通道未授权"
        description="缺少合法的 previewOrigin（只接受本机回环来源）。请从驾驶舱的「页面设计」打开。"
      />
    );
  }

  if (!draft) {
    return (
      <Card size="small">
        <Space direction="vertical" size={8} align="center" style={{ width: "100%", padding: 24 }}>
          <Spin />
          <Typography.Text type="secondary">等待驾驶舱草稿…</Typography.Text>
        </Space>
      </Card>
    );
  }

  const validation = validateSpec(draft);
  const mode = DATA_MODE_TAG[dataMode];
  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      <Alert
        type="info"
        showIcon
        message={
          <Space size={8} wrap>
            <span>预览草稿 · {draft.title}</span>
            <Tag color={mode.color} style={{ marginInlineEnd: 0 }}>
              {mode.label}
            </Tag>
          </Space>
        }
        description={
          <Space direction="vertical" size={2}>
            <span>这是驾驶舱发来的内存草稿，尚未写入项目；关闭预览即丢弃。</span>
            <Typography.Text type="secondary">{mode.hint}</Typography.Text>
          </Space>
        }
      />
      <SpecErrors errors={validation.errors} warnings={validation.warnings} />
      {validation.errors.length > 0 ? (
        <Card size="small">
          <Typography.Text type="secondary">先修好草稿错误；预览不会写入任何文件。</Typography.Text>
        </Card>
      ) : (
        <SpecRenderer spec={draft} isWritableDataSource={() => false} />
      )}
    </Space>
  );
}
