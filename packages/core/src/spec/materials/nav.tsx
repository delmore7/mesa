/**
 * v2.8 导航与布局物料的实现：页头 / 面包屑 / 菜单 / 分栏 / 图钉 / 悬浮按钮 /
 * 轮播 / 水印 / 头像 / 二维码 / 日历。
 *
 * 纪律：不取数、不发请求；导航类只抛事件（back / navigate / select），
 * 由 spec 的动作树决定跳转或写状态。
 */
import { useEffect, useState } from "react";
import {
  Affix as AntAffix,
  Avatar as AntAvatar,
  Breadcrumb as AntBreadcrumb,
  Button,
  Calendar as AntCalendar,
  Empty,
  Tree as AntTree,
  Carousel as AntCarousel,
  FloatButton as AntFloatButton,
  Menu as AntMenu,
  QRCode as AntQRCode,
  Space,
  Splitter as AntSplitter,
  Typography,
  Watermark as AntWatermark,
} from "./ui.ts";
import { ArrowLeftOutlined } from "./ui.ts";
import { dayjs, type Dayjs } from "./ui.ts";

import {
  affixContract,
  anchorContract,
  avatarContract,
  breadcrumbContract,
  calendarContract,
  carouselContract,
  floatButtonContract,
  menuContract,
  pageHeaderContract,
  qrCodeContract,
  splitterContract,
  watermarkContract,
} from "../contracts/nav.ts";
import { defineMaterial } from "../catalog.ts";
import { treeContract } from "../contracts/nav.ts";

function hasNodes(nodes: unknown): boolean {
  if (Array.isArray(nodes)) return nodes.length > 0;
  return nodes !== undefined && nodes !== null && nodes !== false;
}

// ---------------------------------------------------------------- 页头

export const PageHeader = defineMaterial({
  ...pageHeaderContract,
  impl: ({ props, children, slots, emit }) => (
    <div style={{ marginBottom: 12 }}>
      <div style={{ display: "flex", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
        <div style={{ flex: 1, minWidth: 200 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {props.back !== false ? (
              <Button size="small" icon={<ArrowLeftOutlined />} onClick={() => emit("back")}>
                {String(props.backText ?? "返回")}
              </Button>
            ) : null}
            <Typography.Title level={4} style={{ margin: 0 }}>
              {String(props.title ?? "标题")}
            </Typography.Title>
          </div>
          {props.subTitle ? (
            <Typography.Text type="secondary" style={{ display: "block", marginTop: 4 }}>
              {String(props.subTitle)}
            </Typography.Text>
          ) : null}
          {hasNodes(children) ? <div style={{ marginTop: 6 }}>{children}</div> : null}
        </div>
        {hasNodes(slots?.extra) ? <div>{slots?.extra}</div> : null}
      </div>
      {props.divider !== false ? <div style={{ borderBottom: "1px solid #f0f0f0", marginTop: 10 }} /> : null}
    </div>
  ),
});

// ---------------------------------------------------------------- 面包屑

export const Breadcrumb = defineMaterial({
  ...breadcrumbContract,
  impl: ({ props, emit }) => {
    const items = (props.items as Array<{ title: string; href?: string }>) ?? [];
    return (
      <AntBreadcrumb
        separator={String(props.separator ?? "/")}
        items={items.map((item, index) => ({
          title: item.href ? (
            <a onClick={() => emit("navigate", { to: item.href })}>{item.title}</a>
          ) : (
            <span style={{ color: index === items.length - 1 ? undefined : "rgba(0,0,0,0.45)" }}>{item.title}</span>
          ),
        }))}
      />
    );
  },
});

// ---------------------------------------------------------------- 菜单

export const Menu = defineMaterial({
  ...menuContract,
  impl: ({ props, emit }) => {
    const items = (props.items as Array<{ key: string; label: string; disabled?: boolean }>) ?? [];
    const raw = props.selectedKey;
    return (
      <AntMenu
        mode={props.mode as "horizontal"}
        theme={props.theme as "light"}
        selectedKeys={raw === undefined || raw === null || raw === "" ? [] : [String(raw)]}
        items={items.map((item) => ({ key: item.key, label: item.label, disabled: item.disabled }))}
        onClick={({ key }) => emit("select", { key })}
        style={{ minWidth: 240 }}
      />
    );
  },
});

// ---------------------------------------------------------------- 分栏与图钉

export const Splitter = defineMaterial({
  ...splitterContract,
  impl: ({ props, slots }) => {
    const left = Math.round(Number(props.leftSize ?? 50));
    return (
      <AntSplitter
        layout={props.vertical ? "vertical" : "horizontal"}
        style={{ height: props.vertical ? 360 : undefined, minHeight: 120 }}
      >
        <AntSplitter.Panel defaultSize={`${left}%`}>{slots?.left ?? null}</AntSplitter.Panel>
        <AntSplitter.Panel defaultSize={`${100 - left}%`}>{slots?.right ?? null}</AntSplitter.Panel>
      </AntSplitter>
    );
  },
});

export const Affix = defineMaterial({
  ...affixContract,
  impl: ({ props, children }) => (
    <AntAffix offsetTop={Number(props.offsetTop ?? 0)}>
      <div style={{ background: "#fff", padding: "8px 0" }}>{children}</div>
    </AntAffix>
  ),
});

// ---------------------------------------------------------------- 悬浮按钮

export const FloatButton = defineMaterial({
  ...floatButtonContract,
  impl: ({ props, emit }) => {
    if (props.type === "backTop") {
      return <AntFloatButton.BackTop tooltip={props.tooltip ? String(props.tooltip) : "回到顶部"} />;
    }
    return (
      <AntFloatButton
        type={props.type === "primary" ? "primary" : "default"}
        description={props.label ? String(props.label) : undefined}
        tooltip={props.tooltip ? String(props.tooltip) : undefined}
        onClick={() => emit("click")}
      />
    );
  },
});

// ---------------------------------------------------------------- 轮播

export const Carousel = defineMaterial({
  ...carouselContract,
  impl: ({ props }) => {
    const images = (props.images as Array<{ src: string; alt?: string }>) ?? [];
    return (
      <AntCarousel autoplay={Boolean(props.autoplay)} autoplaySpeed={Number(props.interval ?? 4000)}>
        {images.map((image, index) => (
          <div key={`${image.src}-${index}`}>
            <img
              src={image.src}
              alt={image.alt ?? ""}
              style={{ width: "100%", height: Number(props.height ?? 240), objectFit: "cover", display: "block" }}
            />
          </div>
        ))}
      </AntCarousel>
    );
  },
});

// ---------------------------------------------------------------- 水印

export const Watermark = defineMaterial({
  ...watermarkContract,
  impl: ({ props, children }) => (
    <AntWatermark
      content={String(props.text ?? "内部资料")}
      // antd 的水印透明度由 font.color 的 alpha 表达（没有独立 opacity prop）
      font={{ fontSize: Number(props.fontSize ?? 16), color: `rgba(0,0,0,${Number(props.opacity ?? 0.12)})` }}
      rotate={Number(props.rotate ?? -22)}
    >
      <div style={{ minHeight: 80 }}>{children}</div>
    </AntWatermark>
  ),
});

// ---------------------------------------------------------------- 头像与二维码

export const Avatar = defineMaterial({
  ...avatarContract,
  impl: ({ props }) => {
    const size = Number(props.size ?? 40);
    const src = props.src ? String(props.src) : undefined;
    const text = props.text ? String(props.text) : undefined;
    return (
      <AntAvatar
        size={size}
        shape={props.shape as "circle"}
        src={src}
        style={!src && text ? { background: "#1677ff" } : undefined}
      >
        {!src ? (text ?? "?") : null}
      </AntAvatar>
    );
  },
});

export const QRCode = defineMaterial({
  ...qrCodeContract,
  impl: ({ props }) => (
    <AntQRCode
      value={String(props.value ?? "")}
      size={Number(props.size ?? 160)}
      bordered={props.bordered !== false}
    />
  ),
});

// ---------------------------------------------------------------- 锚点

export const Anchor = defineMaterial({
  ...anchorContract,
  impl: ({ props }) => {
    const items = (props.items as Array<{ elementId: string; label: string }>) ?? [];
    return (
      <Space direction={props.direction === "horizontal" ? "horizontal" : "vertical"} size={4}>
        {items.map((item) => (
          <a
            key={item.elementId}
            style={{ fontSize: 12 }}
            onClick={() => {
              const target = document.querySelector(`[data-spec-id="${item.elementId}"]`);
              if (target) {
                const top = target.getBoundingClientRect().top + window.scrollY - Number(props.offsetTop ?? 0);
                window.scrollTo({ top, behavior: "smooth" });
              }
            }}
          >
            {item.label}
          </a>
        ))}
      </Space>
    );
  },
});

// ---------------------------------------------------------------- 日历

export const Calendar = defineMaterial({
  ...calendarContract,
  impl: ({ props, emit }) => {
    // antd Calendar 要 Dayjs（传原生 Date 会在 month()/date() 上崩：整页白屏）
    const [current, setCurrent] = useState<Dayjs>(() => (props.value ? dayjs(String(props.value)) : dayjs()));
    useEffect(() => {
      if (props.value) setCurrent(dayjs(String(props.value)));
    }, [props.value]);
    return (
      <AntCalendar
        fullscreen={Boolean(props.fullscreen)}
        value={current}
        onSelect={(date) => {
          setCurrent(date);
          emit("select", { date: date.format("YYYY-MM-DD") });
        }}
      />
    );
  },
});

// ---------------------------------------------------------------- 树

interface TreeNode {
  key: string;
  title: string;
  children: TreeNode[];
}

export const Tree = defineMaterial({
  ...treeContract,
  impl: ({ props, emit }) => {
    const rows = (props.rows as Array<Record<string, unknown>>) ?? [];
    const idField = String(props.idField ?? "id");
    const parentField = String(props.parentIdField ?? "parent_id");
    const labelField = String(props.labelField ?? "name");
    const byId = new Map<string, Record<string, unknown>>();
    for (const row of rows) byId.set(String(row[idField] ?? ""), row);
    const childrenOf = new Map<string, TreeNode[]>();
    const roots: TreeNode[] = [];
    for (const row of rows) {
      const id = String(row[idField] ?? "");
      if (id === "") continue;
      const node: TreeNode = { key: id, title: String(row[labelField] ?? id), children: [] };
      const parent = row[parentField];
      const parentKey = parent === null || parent === undefined || parent === "" ? "" : String(parent);
      if (parentKey === "" || !byId.has(parentKey)) roots.push(node);
      else {
        const list = childrenOf.get(parentKey) ?? [];
        list.push(node);
        childrenOf.set(parentKey, list);
      }
    }
    const attach = (nodes: TreeNode[]): TreeNode[] => nodes.map((node) => ({ ...node, children: attach(childrenOf.get(node.key) ?? []) }));
    const treeData = attach(roots);
    if (rows.length === 0) {
      return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={String(props.emptyText ?? "暂无数据")} />;
    }
    return (
      <AntTree
        treeData={treeData}
        defaultExpandAll={Boolean(props.expandAll)}
        showLine={Boolean(props.showLine)}
        onSelect={(keys) => {
          const id = String(keys[0] ?? "");
          emit("select", { id, node: byId.get(id) ?? null });
        }}
      />
    );
  },
});
