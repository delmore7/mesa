/**
 * v2.7 物料补全（第一批）的实现：反馈 / 浮层 / 状态 / 空态 / 导航片段。
 *
 * 纪律（与既有物料一致）：
 *  - 纯展示与交互，**不取数、不发请求**（需要数据的场景由 spec 把值绑进来）；
 *  - 危险动作只抛事件（Popconfirm.confirm / Dropdown.select / Segmented.change），
 *    由 spec 的动作树决定「执行什么、写哪个状态」——物料不碰写通道（铁律 2）。
 */
import {
  Badge as AntBadge,
  Button,
  Collapse as AntCollapse,
  Divider as AntDivider,
  Dropdown as AntDropdown,
  Empty as AntEmpty,
  Image as AntImage,
  Popconfirm as AntPopconfirm,
  Popover as AntPopover,
  Progress as AntProgress,
  Result as AntResult,
  Segmented as AntSegmented,
  Skeleton as AntSkeleton,
  Typography,
} from "./ui.ts";

import {
  badgeContract,
  collapseContract,
  dividerContract,
  dropdownContract,
  emptyContract,
  imageContract,
  popconfirmContract,
  popoverContract,
  progressContract,
  resultContract,
  segmentedContract,
  skeletonContract,
} from "../contracts/feedback.ts";
import { defineMaterial } from "../catalog.ts";

/** 「有没有子元素」统一判定：渲染器对空插槽传的是空数组，不是 undefined */
function hasNodes(nodes: unknown): boolean {
  if (Array.isArray(nodes)) return nodes.length > 0;
  return nodes !== undefined && nodes !== null && nodes !== false;
}

// ---------------------------------------------------------------- 危险操作确认

export const Popconfirm = defineMaterial({
  ...popconfirmContract,
  impl: ({ props, children, emit }) => {
    const okText = String(props.okText ?? "确定");
    const cancelText = String(props.cancelText ?? "取消");
    return (
      <AntPopconfirm
        title={props.title ? String(props.title) : "确定执行该操作？"}
        description={props.description ? String(props.description) : undefined}
        okText={okText}
        cancelText={cancelText}
        okButtonProps={{ danger: props.danger !== false }}
        placement={props.placement as "top"}
        onConfirm={() => emit("confirm")}
      >
        {hasNodes(children) ? (
          children
        ) : (
          <Button danger={props.danger !== false} size="small">
            {okText}
          </Button>
        )}
      </AntPopconfirm>
    );
  },
});

// ---------------------------------------------------------------- 下拉菜单

export const Dropdown = defineMaterial({
  ...dropdownContract,
  impl: ({ props, children, emit }) => {
    const items = (props.items as Array<{ key: string; label: string; danger?: boolean; disabled?: boolean }>) ?? [];
    const trigger = props.trigger as "click" | "hover";
    return (
      <AntDropdown
        trigger={[trigger]}
        placement={props.placement as "bottomLeft"}
        menu={{
          items: items.map((item) => ({
            key: item.key,
            label: item.label,
            danger: item.danger,
            disabled: item.disabled,
          })),
          onClick: ({ key }) => emit("select", { key }),
        }}
      >
        {hasNodes(children) ? (
          children
        ) : (
          <Button type={props.buttonType as "default"} size="small">
            {String(props.label ?? "更多操作")}
          </Button>
        )}
      </AntDropdown>
    );
  },
});

// ---------------------------------------------------------------- 可交互浮层

export const Popover = defineMaterial({
  ...popoverContract,
  impl: ({ props, children, slots }) => {
    const title = props.title === undefined || props.title === null ? "" : String(props.title);
    const content = slots?.content;
    return (
      <AntPopover
        title={title || undefined}
        content={hasNodes(content) ? content : <Typography.Text type="secondary">（未配置浮层内容）</Typography.Text>}
        placement={props.placement as "bottom"}
        trigger={props.trigger as "click"}
        styles={{ root: { maxWidth: props.maxWidth as number } }}
      >
        <span style={{ display: "inline-block", maxWidth: "100%" }}>
          {hasNodes(children) ? children : title || "点击查看"}
        </span>
      </AntPopover>
    );
  },
});

// ---------------------------------------------------------------- 状态与进度

export const Badge = defineMaterial({
  ...badgeContract,
  impl: ({ props }) => {
    const count = typeof props.count === "number" ? props.count : undefined;
    if (count !== undefined || props.dot) {
      return (
        <AntBadge
          count={count}
          dot={Boolean(props.dot)}
          overflowCount={props.overflowCount as number}
          color={props.color as string | undefined}
          text={props.text ? String(props.text) : undefined}
        />
      );
    }
    if (props.status) {
      return (
        <AntBadge
          status={props.status as "success"}
          text={props.text ? String(props.text) : undefined}
        />
      );
    }
    return (
      <AntBadge
        color={props.color as string | undefined}
        text={props.text ? String(props.text) : "—"}
      />
    );
  },
});

export const Progress = defineMaterial({
  ...progressContract,
  impl: ({ props }) => (
    <AntProgress
      percent={Number(props.percent ?? 0)}
      type={props.type as "line"}
      status={props.status as "normal" | undefined}
      strokeColor={props.strokeColor as string | undefined}
      showInfo={props.showInfo !== false}
      size={props.size as number | undefined}
    />
  ),
});

// ---------------------------------------------------------------- 空态与结果

export const Empty = defineMaterial({
  ...emptyContract,
  impl: ({ props }) => (
    <AntEmpty
      image={props.image === "default" ? AntEmpty.PRESENTED_IMAGE_DEFAULT : AntEmpty.PRESENTED_IMAGE_SIMPLE}
      description={<Typography.Text type="secondary">{String(props.description ?? "暂无数据")}</Typography.Text>}
    />
  ),
});

export const Result = defineMaterial({
  ...resultContract,
  impl: ({ props, children }) => (
    <AntResult
      status={props.status as "info"}
      title={String(props.title ?? "结果")}
      subTitle={props.subTitle ? String(props.subTitle) : undefined}
      extra={hasNodes(children) ? children : undefined}
    />
  ),
});

export const Skeleton = defineMaterial({
  ...skeletonContract,
  impl: ({ props, children }) => {
    if (!props.loading) {
      return <>{hasNodes(children) ? children : null}</>;
    }
    const rows = typeof props.rows === "number" ? props.rows : 3;
    const skeleton = (
      <AntSkeleton
        active={props.active !== false}
        avatar={Boolean(props.avatar)}
        paragraph={{ rows }}
      />
    );
    return hasNodes(children) ? skeleton : skeleton;
  },
});

export const Divider = defineMaterial({
  ...dividerContract,
  impl: ({ props }) => (
    <AntDivider
      orientation={props.orientation as "center"}
      dashed={Boolean(props.dashed)}
      type={props.vertical ? "vertical" : "horizontal"}
    >
      {props.text ? String(props.text) : undefined}
    </AntDivider>
  ),
});

// ---------------------------------------------------------------- 折叠与分段

export const Collapse = defineMaterial({
  ...collapseContract,
  impl: ({ props }) => {
    const items = (props.items as Array<{ key: string; label: string; text?: string }>) ?? [];
    return (
      <AntCollapse
        accordion={Boolean(props.accordion)}
        bordered={props.bordered !== false}
        defaultActiveKey={props.defaultActiveKey as string[] | undefined}
        items={items.map((item) => ({
          key: item.key,
          label: item.label,
          children: (
            <Typography.Text type={item.text ? undefined : "secondary"}>
              {item.text ?? "—"}
            </Typography.Text>
          ),
        }))}
      />
    );
  },
});

export const Segmented = defineMaterial({
  ...segmentedContract,
  impl: ({ props, emit }) => {
    const options = (props.options as Array<{ label: string; value: string }>) ?? [];
    const raw = props.value;
    const value = raw === undefined || raw === null || raw === "" ? undefined : String(raw);
    return (
      <AntSegmented
        options={options}
        value={value}
        block={Boolean(props.block)}
        size={props.size as "middle"}
        onChange={(next) => emit("change", { value: next })}
      />
    );
  },
});

// ---------------------------------------------------------------- 图片

export const Image = defineMaterial({
  ...imageContract,
  impl: ({ props }) => {
    const src = props.src === undefined || props.src === null ? "" : String(props.src);
    if (!src) {
      return (
        <Typography.Text type="secondary">{String(props.alt ?? "（未设置图片地址）")}</Typography.Text>
      );
    }
    return (
      <AntImage
        src={src}
        alt={props.alt ? String(props.alt) : undefined}
        width={props.width as number | undefined}
        height={props.height as number | undefined}
        preview={props.preview !== false}
        fallback={props.fallback ? String(props.fallback) : undefined}
        style={{ objectFit: "contain" }}
      />
    );
  },
});
