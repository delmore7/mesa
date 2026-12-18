/**
 * PageSpec v2 渲染器（workbench 端）。
 *
 * 从 SpecPages.tsx 拆出来的原因：编排列表（SpecPageList）依赖 PRESETS（恢复预设、播种），
 * 属于配置台能力；而渲染器是业务台必需。拆开后 workbench 构建不会把 presets 带进产物。
 */
import { useEffect, useMemo, useRef, type ReactElement } from "react";
import { Card, Result, Space, Typography } from "antd";

import { validateSpec } from "../../spec/catalog.ts";
import type { MbelFunctions } from "../../mbel/functions.ts";
import { SpecFallback, SpecErrors, SpecRenderer } from "../../spec/renderer.tsx";
import { createServerPrefs } from "../../server/prefs.ts";
import { decodeDrillParam, encodeDrillParam, type DrillSnapshot } from "../../spec/drill.ts";
import { parseHash, useHashLocation } from "../../router/hashRouter.tsx";

const serverPrefs = createServerPrefs();
import { useSpec } from "../../spec/store.ts";
// 物料注册：渲染器需要物料已注册（幂等，import 即注册）
import "../../spec/materials/index.ts";
import "../materials/refineMaterials.tsx";

export function SpecPageHost({
  id,
  isWritableDataSource,
  runCommand,
  runApprovalSubmit,
  deliverNotification,
  shareRecord,
  mbelFunctions,
}: {
  id: string;
  /** 写门禁（v2.3）：可选；不传 = 写动作全部拒绝（workbench 的默认形态） */
  isWritableDataSource?: (dataSourceName?: string) => boolean;
  /** 命令执行器（business-logic.md §3.4）：studio 注入 mock 执行器；workbench 不传 = command.invoke 零副作用失败 */
  runCommand?: (command: string, input: Record<string, unknown>) => Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }>;
  runApprovalSubmit?: (definition: string, resourceId: string, payload: Record<string, unknown>) => Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }>;
  /** notify(to) 的站内信投递 */
  deliverNotification?: (input: { to: string; title: string; kind?: string }) => Promise<{ ok: boolean; error?: { code?: string; message?: string } }>;
  shareRecord?: (input: { dataSource?: string; resource: string; recordId: string; expiresAt?: string }) => Promise<{ ok: boolean; token?: string; pageUrl?: string; error?: { code?: string; message?: string } }>;
  /** 项目表达式函数集（functions.json）；$expr 可调用其中函数 */
  mbelFunctions?: MbelFunctions | null;
}): ReactElement {
  const spec = useSpec(id);
  const location = useHashLocation();
  const queryString = location.query.toString();
  const currentDrills = useMemo(() => decodeDrillParam(location.query.get("drill")), [queryString]);
  const initialDrills = useRef(currentDrills).current;
  useEffect(() => {
    const previous = window.history.state && typeof window.history.state === "object" ? window.history.state : {};
    if ((previous as { moduDrill?: { pageId?: string } }).moduDrill?.pageId === id) return;
    window.history.replaceState(
      { ...(previous as Record<string, unknown>), moduDrill: { pageId: id, depth: 0 } },
      "",
      window.location.href,
    );
  }, [id]);
  const drillNavigate = (snapshot: DrillSnapshot, intent: "enter" | "back" | "to") => {
    const historyState = window.history.state as { moduDrill?: { pageId?: string; depth?: number } } | null;
    if (intent === "back" && historyState?.moduDrill?.pageId === id && Number(historyState.moduDrill.depth) > 0) {
      window.history.back();
      return;
    }
    const current = parseHash(window.location.hash);
    const params = new URLSearchParams(current.query.toString());
    const encoded = encodeDrillParam(snapshot);
    if (encoded) params.set("drill", encoded);
    else params.delete("drill");
    const search = params.toString();
    const nextHref = `#${current.pathname}${search ? `?${search}` : ""}`;
    const depth = Object.values(snapshot).reduce(
      (max, frames) => Math.max(max, Array.isArray(frames) ? frames.length : 0),
      0,
    );
    const markerDepth = intent === "back" ? 0 : depth;
    const prior = window.history.state && typeof window.history.state === "object" ? (window.history.state as Record<string, unknown>) : {};
    window.history.pushState({ ...prior, moduDrill: { pageId: id, depth: markerDepth } }, "", nextHref);
    window.dispatchEvent(new Event("hashchange"));
  };
  const validation = useMemo(() => (spec ? validateSpec(spec) : undefined), [spec]);
  /*
   * 页面自带 PageHeader 时不再渲染平台标题行：
   * 否则同一页会出现两遍标题（平台一行 + 页内一行），原型式的 admin 布局也拿不到
   * 「标题在内容区里、顶栏只留面包屑」的层级。description 是给读 spec 的人看的说明，
   * 同样只在没有页内标题时兜底显示。
   */
  const hasOwnHeader = useMemo(
    () => (spec ? Object.values(spec.elements).some((element) => element.type === "PageHeader") : false),
    [spec],
  );

  if (!spec) {
    return (
      <Result
        status="404"
        title="页面不存在"
        subTitle={`本地数据库里没有 id=${id} 的页面 spec`}
        extra={<SpecFallback />}
      />
    );
  }

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      {hasOwnHeader ? null : (
        <>
          <Space wrap align="center" style={{ justifyContent: "space-between", width: "100%" }}>
            <Space wrap align="center">
              <Typography.Title level={4} style={{ margin: 0 }}>
                {spec.title}
              </Typography.Title>
            </Space>
          </Space>

          {spec.description ? <Typography.Text type="secondary">{spec.description}</Typography.Text> : null}
        </>
      )}

      {validation ? <SpecErrors errors={validation.errors} warnings={validation.warnings} /> : null}

      {validation && validation.errors.length > 0 ? (
        <Card size="small">
          <Typography.Text type="secondary">
            先修好上面的错误再渲染；也可以在手册第 5 章学习这些报错的含义。
          </Typography.Text>
        </Card>
      ) : (
        <SpecRenderer spec={spec} isWritableDataSource={isWritableDataSource} runCommand={runCommand} runApprovalSubmit={runApprovalSubmit} deliverNotification={deliverNotification} shareRecord={shareRecord} mbelFunctions={mbelFunctions} prefs={serverPrefs} drillUrl={{ initial: initialDrills, current: currentDrills, onNavigate: drillNavigate }} />
      )}
    </Space>
  );
}
