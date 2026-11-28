/**
 * 布局物料：Stack / Row / Col / Card / Tabs / Text。
 *
 * 这些是最基础的"容器与排版"，对应需求 ④「组件和组件的排版可以自由组合」。
 * 设计取舍：**主路径用流式/网格布局（可校验、可 diff、对 AI 友好）**，
 * 不把绝对定位坐标写进 spec —— 那是 tmagic 用独立 positions 文件解决的问题。
 */
import { Button, Card as AntCard, Col as AntCol, Drawer as AntDrawer, Modal as AntModal, Row as AntRow, Space, Tabs as AntTabs, Tooltip as AntTooltip, Typography } from "./ui.ts";
import {
  cardContract,
  colContract,
  drawerContract,
  modalContract,
  rowContract,
  stackContract,
  sectionContract,
  tabsContract,
  textContract,
  tooltipContract,
} from "../contracts/layout.ts";
import { defineMaterial } from "../catalog.ts";


export const Stack = defineMaterial({
    ...stackContract,
  impl: ({ props, children }) => (
    <Space
      direction={props.direction as "vertical" | "horizontal"}
      size={props.gap as number | undefined}
      wrap={Boolean(props.wrap)}
      align={props.align as "start" | undefined}
      style={props.fullWidth ? { width: "100%" } : undefined}
    >
      {children}
    </Space>
  ),
});

export const Row = defineMaterial({
    ...rowContract,
  impl: ({ props, children }) => (
    <AntRow
      gutter={props.gutter as number}
      align={props.align as "middle" | undefined}
      justify={props.justify as "start" | undefined}
    >
      {children}
    </AntRow>
  ),
});

export const Col = defineMaterial({
    ...colContract,
  impl: ({ props, children }) => (
    <AntCol
      span={props.span as number}
      xs={props.xs as number | undefined}
      md={props.md as number | undefined}
      lg={props.lg as number | undefined}
      xl={props.xl as number | undefined}
    >
      {children}
    </AntCol>
  ),
});

export const Card = defineMaterial({
    ...cardContract,
  impl: ({ props, children, slots }) => (
    <AntCard
      title={props.title as string | undefined}
      size={props.size as "small" | "default"}
      variant={props.bordered === false ? "borderless" : "outlined"}
      loading={Boolean(props.loading)}
      extra={slots?.extra}
      styles={props.bodyPadding === undefined ? undefined : { body: { padding: props.bodyPadding as number } }}
    >
      {children}
    </AntCard>
  ),
});

export const Tabs = defineMaterial({
    ...tabsContract,
  impl: ({ props, children, emit }) => {
    const items = props.items as Array<{ key: string; label: string }>;
    const childArray = Array.isArray(children) ? children : [children];
    return (
      <AntTabs
        defaultActiveKey={props.defaultActiveKey as string | undefined}
        onChange={(key) => emit("change", { key })}
        items={items.map((item, index) => ({
          key: item.key,
          label: item.label,
          children: childArray[index] ?? null,
        }))}
      />
    );
  },
});

export const Text = defineMaterial({
    ...textContract,
  impl: ({ props }) => {
    const text = props.text === undefined || props.text === null ? "" : String(props.text);
    if (props.level) {
      return (
        <Typography.Title level={props.level as 1 | 2 | 3 | 4 | 5} type={props.type as "secondary" | undefined} style={{ margin: 0 }}>
          {text}
        </Typography.Title>
      );
    }
    return (
      <Typography.Text
        type={props.type as "secondary" | undefined}
        strong={Boolean(props.strong)}
        code={Boolean(props.code)}
        copyable={Boolean(props.copyable)}
        ellipsis={Boolean(props.ellipsis)}
      >
        {text}
      </Typography.Text>
    );
  },
});

/** Section（v2）：带标题的可视分区；span 控制 24 栅格中的宽度占比（24 = 占满） */
export const Section = defineMaterial({
  ...sectionContract,
  impl: ({ props, children }) => {
    const span = typeof props.span === "number" ? Math.min(24, Math.max(1, props.span)) : 24;
    return (
      <div
        style={{
          border: props.bordered === false ? undefined : "1px dashed #d9d9d9",
          borderRadius: 8,
          padding: 12,
          minHeight: (props.minHeight as number | undefined) ?? undefined,
          background: "#fff",
          // span < 24 时按栅格占比收窄（右侧留白即"让出宽度"）；24 占满，视觉与旧版一致
          width: span < 24 ? `${(span / 24) * 100}%` : undefined,
        }}
      >
        {props.title || props.description ? (
          <div style={{ marginBottom: 8 }}>
            {props.title ? (
              <Typography.Text strong style={{ fontSize: 13 }}>
                {String(props.title)}
              </Typography.Text>
            ) : null}
            {props.description ? (
              <div>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {String(props.description)}
                </Typography.Text>
              </div>
            ) : null}
          </div>
        ) : null}
        {children}
      </div>
    );
  },
});

// ---------------------------------------------------------------- v2.3：弹层物料

/**
 * open 的布尔化：状态可能来自 JSON/REST（`"false"` 字符串）——`Boolean("false")` 是 true，
 * 会让弹层「明明写的是 false 却自己弹出来」。这里显式收口这类字符串。
 */
function openOf(value: unknown): boolean {
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    return !(text === "" || text === "false" || text === "0" || text === "no" || text === "null");
  }
  return Boolean(value);
}

export const Modal = defineMaterial({
  ...modalContract,
  impl: ({ props, children, slots, emit }) => {
    const footerNodes = slots?.footer;
    const hasFooter = Array.isArray(footerNodes) ? footerNodes.length > 0 : footerNodes !== undefined && footerNodes !== null;
    return (
      <AntModal
        open={openOf(props.open)}
        title={props.title as string | undefined}
        width={props.width as number}
        onCancel={() => emit("close")}
        footer={
          hasFooter
            ? footerNodes
            : props.showFooter
              ? <Button type="primary" onClick={() => emit("close")}>{String(props.okText ?? "确定")}</Button>
              : null
        }
      >
        {children}
      </AntModal>
    );
  },
});

export const Drawer = defineMaterial({
  ...drawerContract,
  impl: ({ props, children, slots, emit }) => {
    const extraNodes = slots?.extra;
    const footerNodes = slots?.footer;
    const hasExtra = Array.isArray(extraNodes) ? extraNodes.length > 0 : extraNodes !== undefined && extraNodes !== null;
    const hasFooter = Array.isArray(footerNodes) ? footerNodes.length > 0 : footerNodes !== undefined && footerNodes !== null;
    return (
      <AntDrawer
        open={openOf(props.open)}
        title={props.title as string | undefined}
        width={props.width as number}
        placement={props.placement as "right"}
        closable={props.closable !== false}
        maskClosable={props.maskClosable !== false}
        destroyOnHidden={Boolean(props.destroyOnHidden)}
        extra={hasExtra ? extraNodes : undefined}
        footer={hasFooter ? footerNodes : undefined}
        onClose={() => emit("close")}
      >
        {children}
      </AntDrawer>
    );
  },
});

// ---------------------------------------------------------------- v2.6：悬浮提示

/**
 * Tooltip（v2.6）：子元素包一层悬浮提示。
 *
 * antd Tooltip 要求唯一可挂 ref 的子节点 —— 统一包一层 `<span>`（inline-block），
 * 因此文本/图标/卡片都能当触发器。没有子元素时用 title 自身当触发器，
 * 保证编辑器画布上「放进来就能看见」（否则空插槽悬浮物料不可选中）。
 */
export const Tooltip = defineMaterial({
  ...tooltipContract,
  impl: ({ props, children, slots }) => {
    const title = props.title === undefined || props.title === null ? "" : String(props.title);
    // 内容优先级：content 插槽（富内容）> title（文本）> 无（不弹出）
    const contentNodes = slots?.content;
    const hasContent = Array.isArray(contentNodes)
      ? contentNodes.length > 0
      : contentNodes !== undefined && contentNodes !== null;
    // 注意：无子元素时渲染器传的是**空数组**（不是 undefined）——必须按「长度 0」判定，
    // 否则 `children ?? fallback` 会渲染一个空 span，触发器不可见/不可选中。
    const hasChildren = Array.isArray(children) ? children.length > 0 : children !== undefined && children !== null;
    return (
      <AntTooltip
        title={hasContent ? contentNodes : title || undefined}
        placement={props.placement as "top"}
        trigger={props.trigger as "hover"}
        arrow={props.arrow !== false}
        color={props.color as string | undefined}
        styles={{ root: { maxWidth: props.maxWidth as number } }}
      >
        <span style={{ display: "inline-block", maxWidth: "100%" }}>
          {hasChildren ? children : (title || "悬浮查看")}
        </span>
      </AntTooltip>
    );
  },
});
