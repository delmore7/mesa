/**
 * 数据物料：DataTable / Descriptions / Stat / Tags / JsonViewer / DataForm（v2.3 采集端）。
 *
 * 这些物料是**纯展示/纯采集**的：数据一律由 spec 的 action 拉取后经 `$state` 传入
 * （或 v2 data 自取数，见 dataSource.tsx），物料内部不写数据源。
 * v2.4（materials.md §1）：DataTable 列渲染词汇 + 行操作；DataForm 字段类型 + 字典。
 */
import { Alert, AutoComplete, Avatar, Button, Checkbox, ColorPicker, DatePicker, Descriptions as AntDescriptions, Empty, Form as AntForm, Input, InputNumber, Progress, Radio, Rate, Select, Slider, Space, Spin, Statistic, Switch, Table, Tag, TimePicker, Tooltip, Typography, Upload, UploadOutlined } from "./ui.ts";
import type { Rule } from "./ui.ts";
import type { ColumnsType } from "./ui.ts";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { useList, type BaseRecord } from "@refinedev/core";
import { dayjs } from "./ui.ts";
import { catalogStore } from "../../catalog/catalogStore.ts";
import { ValueCell } from "../../components/ValueCell.tsx";
import { prettyJson, truncate } from "../../components/format.ts";
import { truncationNotice } from "./notice.ts";
import { systemStore, useSystem } from "../../system/store.ts";
import { getServerUrl, getToken } from "../../server/config.ts";
import { commandApiPrefix } from "../../datasources/proxyProvider.ts";
import {
  calloutContract,
  conditionNeedsKernel,
  dataFormContract,
  dataTableContract,
  descriptionsContract,
  evaluateFormCondition,
  formatForDisplay,
  jsonViewerContract,
  parseFromDisplay,
  statContract,
  tagsContract,
} from "../contracts/data.ts";
import { ensureMbel, evalMbelSync, isKernelReady, subscribeKernel } from "../../mbel/bridge.ts";
import { defineMaterial } from "../catalog.ts";
import { aggregateRows, type SummaryAgg } from "../summary.ts";
import type { FormCondition, NumberDisplaySpec } from "../contracts/data.ts";

/** columnStyleSchema 的实现侧形状（与契约保持同步） */
interface ColumnStyle {
  title?: string;
  width?: number;
  align?: "left" | "center" | "right";
  render?: "auto" | "tag" | "tags" | "avatar" | "link" | "number" | "currency" | "progress" | "datetime" | "date";
  precision?: number;
  unit?: string;
  currency?: string;
  hrefField?: string;
  colorMap?: Record<string, string>;
  valueMap?: Record<string, string>;
  subField?: string;
  emptyText?: string;
}

/** 头像色板：按文本稳定取色，同一个人/同一个值在任何页面颜色一致 */
const AVATAR_PALETTE = ["#1677ff", "#52c41a", "#faad14", "#f5222d", "#722ed1", "#13c2c2", "#eb2f96", "#fa8c16"];
function avatarColor(text: string): string {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length]!;
}

/**
 * 十进制字符串四舍五入到 `digits` 位，**不经 double**。
 *
 * 为什么不用 `Number(v).toFixed(d)`：合计/金额列在库里是 numeric，回来是**字符串**
 * （任务 H 保它到 21 位有效数字），`Number()` 一进一出就把它压成最近的双精度浮点，
 * `0.100000000000000000005` 会被读成 `0.1`。展示层没有权利改写数据的精度。
 *
 * 放这里而不是 `components/format.ts`：任务 G 的文件边界只含物料两页，统计卡与表尾
 * 合计共用这一份口径；后续要挪到 format.ts 再单独开卡。
 */
export function roundDecimalText(value: string, digits: number): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) return value; // 不是十进制字面量（科学计数、NaN…）：原样交回上层
  const sign = match[1] ?? "";
  const intPart = match[2] ?? "";
  const fracPart = match[3] ?? "";
  if (fracPart.length <= digits) {
    return `${sign}${intPart}${digits > 0 ? `.${fracPart.padEnd(digits, "0")}` : ""}`;
  }
  // 进位用 BigInt：`999.996 → 1000.00` 会跨过小数点，纯字符串拼接算不出来
  const carried = BigInt(`${intPart}${fracPart.slice(0, digits)}`) + (Number(fracPart[digits]) >= 5 ? 1n : 0n);
  const text = String(carried).padStart(intPart.length + digits, "0");
  const split = text.length - digits;
  return `${sign}${text.slice(0, split)}${digits > 0 ? `.${text.slice(split)}` : ""}`;
}

/** 显式渲染词汇 → 单元格（materials.md §2.2：封闭枚举，不是模板表达式） */
function renderStyledCell(
  value: unknown,
  record: Record<string, unknown>,
  style: ColumnStyle,
): React.ReactNode {
  switch (style.render) {
    case "tag": {
      const raw = String(value ?? "");
      return value === undefined || value === null || value === "" ? (
        <Typography.Text type="secondary">—</Typography.Text>
      ) : (
        <Tag color={style.colorMap?.[raw]}>{style.valueMap?.[raw] ?? raw}</Tag>
      );
    }
    /** 数组值 → 多个标签（岗位、监测项目等多值列）；colorMap 按单个值取色 */
    case "tags": {
      const list = Array.isArray(value) ? value : [value];
      return (
        <Space size={4} wrap>
          {list.map((item, index) => (
            <Tag key={`${String(item)}-${index}`} color={style.colorMap?.[String(item)]}>
              {style.valueMap?.[String(item)] ?? String(item)}
            </Tag>
          ))}
        </Space>
      );
    }
    /** 首字色块 + 文本（原型的姓名列）；颜色按值稳定散列，或由 colorMap 显式指定 */
    case "avatar": {
      const label = String(value ?? "");
      const initial = Array.from(label)[0] ?? "?";
      return (
        <Space size={8}>
          <Avatar size={24} style={{ backgroundColor: style.colorMap?.[label] ?? avatarColor(label), fontSize: 12 }}>
            {initial}
          </Avatar>
          <span>{label}</span>
        </Space>
      );
    }
    case "link": {
      const href = style.hrefField ? String(record[style.hrefField] ?? "") : String(value ?? "");
      if (!href) return <Typography.Text type="secondary">—</Typography.Text>;
      return (
        <a href={href} target="_blank" rel="noreferrer">
          {String(value ?? href)}
        </a>
      );
    }
    case "number": {
      const digits = style.precision ?? 0;
      const text = typeof value === "string" ? value.trim() : String(value);
      // 十进制字面量按字符串处理（保住精度）；别的形态（布尔串等）才退回 double
      const isDecimalText = /^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(text);
      if (!isDecimalText) {
        const n = Number(text);
        if (Number.isNaN(n)) return <Typography.Text type="secondary">—</Typography.Text>;
        return (
          <span>
            {n.toFixed(digits)}
            {style.unit ? <Typography.Text type="secondary"> {style.unit}</Typography.Text> : null}
          </span>
        );
      }
      return (
        <span>
          {roundDecimalText(text, digits)}
          {style.unit ? <Typography.Text type="secondary"> {style.unit}</Typography.Text> : null}
        </span>
      );
    }
    case "currency": {
      const n = typeof value === "number" ? value : Number(value);
      if (Number.isNaN(n)) return <Typography.Text type="secondary">—</Typography.Text>;
      const digits = style.precision ?? 2;
      return (
        <span>
          {new Intl.NumberFormat("zh-CN", {
            style: "currency",
            currency: style.currency ?? "CNY",
            minimumFractionDigits: digits,
            maximumFractionDigits: digits,
          }).format(n)}
        </span>
      );
    }
    case "progress": {
      const n = typeof value === "number" ? value : Number(value);
      const percent = Number.isNaN(n) ? 0 : Math.max(0, Math.min(100, n));
      return <Progress percent={percent} size="small" />;
    }
    case "datetime": {
      const parsed = dayjs(String(value ?? ""));
      return parsed.isValid() ? parsed.format("YYYY-MM-DD HH:mm") : String(value ?? "—");
    }
    /** date：库里 date 列回来是零点时间戳（2010-08-15T00:00:00.000Z），只显示日期部分 */
    case "date": {
      const parsed = dayjs(String(value ?? ""));
      return parsed.isValid() ? parsed.format("YYYY-MM-DD") : String(value ?? "—");
    }
    default:
      return null; // auto：由调用方落回 ValueCell
  }
}

function formatSummaryValue(value: number | undefined, precision?: number): string {
  if (value === undefined) return "";
  const digits = precision ?? (Number.isInteger(value) ? 0 : 2);
  return value.toLocaleString("zh-CN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export const DataTable = defineMaterial({
    ...dataTableContract,
  impl: ({ props, emit }) => {
    const rows = (props.rows as Array<Record<string, unknown>>) ?? [];
    const table = typeof props.resource === "string" ? catalogStore.getTable(props.resource) : undefined;
    const columnNames =
      (props.columns as string[] | undefined) ??
      (table
        ? [...new Set([...table.primaryKey, ...table.columns.slice(0, 8).map((column) => column.name)])]
        : [...new Set(rows.flatMap((row) => Object.keys(row)))]);
    const styleMap = (props.columnStyle as Record<string, ColumnStyle> | undefined) ?? {};
    const rowActions = (props.rowActions as Array<{ key: string; label: string; danger?: boolean; when?: string }> | undefined) ?? [];
    // 行操作的 when 按 env {row} 求值（approval G12）：表达式要 MBEL 内核（懒加载），就绪前先不渲染按钮
    const rowActionNeedsKernel = rowActions.some((action) => typeof action.when === "string" && action.when !== "");
    const kernelReady = useSyncExternalStore(subscribeKernel, isKernelReady, () => false);
    useEffect(() => {
      if (rowActionNeedsKernel && !kernelReady) void ensureMbel();
    }, [rowActionNeedsKernel, kernelReady]);
    const visibleRowActions = (record: Record<string, unknown>) =>
      rowActions.filter((action) => {
        if (typeof action.when !== "string" || action.when === "") return true;
        if (!kernelReady) return false;
        try {
          return evalMbelSync(action.when, { row: record }, null) === true;
        } catch {
          return false; // 表达式求值失败按「不显示」折平——服务端闸门仍是最终防线
        }
      });
    // v2.7：客户端排序（数字按数值，其余按字符串）；服务端排序仍由 action.sort 决定
    const sortable = new Set((props.sortable as string[] | undefined) ?? []);

    const columns: ColumnsType<Record<string, unknown>> = columnNames.map((name) => {
      const meta = table?.columns.find((column) => column.name === name);
      const style = styleMap[name];
      return {
        title: style?.title
          ? style.title
          : meta?.label
            ? meta.label
            : meta?.description
              ? <Tooltip title={meta.description}>{name}</Tooltip>
              : name,
        dataIndex: name,
        key: name,
        width: style?.width,
        ellipsis: !style?.render && (meta?.kind === "text" || meta?.kind === "json"),
        align: (style?.align ??
          (meta?.kind === "integer" || meta?.kind === "number" ? "right" : undefined)) as
          | "left"
          | "center"
          | "right"
          | undefined,
        sorter: sortable.has(name)
          ? (a: Record<string, unknown>, b: Record<string, unknown>) => {
              const left = a[name];
              const right = b[name];
              if (typeof left === "number" && typeof right === "number") return left - right;
              return String(left ?? "").localeCompare(String(right ?? ""), "zh-CN");
            }
          : undefined,
        render: (value: unknown, record: Record<string, unknown>) => {
          // 空值优先：render:"number" 会把 null 变成 Number(null)=0，
          // 于是「没填」在界面上成了一个具体的 0 —— 这是最容易被误读的一类错。
          const empty = value === null || value === undefined || value === "";
          const main = empty ? (
            <Typography.Text type="secondary">{style?.emptyText ?? "—"}</Typography.Text>
          ) : style?.render && style.render !== "auto" ? (
            renderStyledCell(value, record, style)
          ) : (
            <ValueCell value={value} column={meta} schema={table?.schema ?? "public"} />
          );
          // 副文本取同一行的另一个字段（如「有效期至」下方的「剩 22 天」）
          if (!style?.subField) return main;
          const sub = record[style.subField];
          if (sub === null || sub === undefined || sub === "") return main;
          return (
            <div>
              <div>{main}</div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>{String(sub)}</Typography.Text>
            </div>
          );
        },
      };
    });

    if (rowActions.length > 0) {
      columns.push({
        title: "操作",
        key: "__actions",
        width: Math.max(72, rowActions.length * 64),
        render: (_: unknown, record: Record<string, unknown>) => (
          <Space size={0}>
            {visibleRowActions(record).map((action) => (
              <Button
                key={action.key}
                type="link"
                size="small"
                danger={Boolean(action.danger)}
                onClick={(event) => {
                  event.stopPropagation(); // 行操作不触发 rowClick
                  emit("rowAction", { row: record, key: action.key });
                }}
              >
                {action.label}
              </Button>
            ))}
          </Space>
        ),
      });
    }

    // rowKey 用字符串字段名（antd 已废弃 function 的 index 参数）；无公共键时交回 antd 默认
    const rowKeyField =
      rows.length > 0 && rows.every((row) => row.id !== undefined)
        ? "id"
        : rows.length > 0 && rows.every((row) => row.uuid !== undefined)
          ? "uuid"
          : undefined;
    /*
     * 截断可见性（任务 G 主张 3）：total 通常 $state 绑定 resource.list 的 totalInto。
     * 已知总数 > 行数、或总数未知但顶满页长 → 底部「按当前页」脚注——截断结果不允许当全量呈现。
     */
    const notice = truncationNotice(
      (props.total as number | null | undefined) ?? null,
      rows.length,
      typeof props.pageSize === "number" ? (props.pageSize as number) : undefined,
    );
    const summarySpec = (props.summary as Array<{ field: string; agg: SummaryAgg; label?: string; precision?: number }> | undefined) ?? [];
    const summaryValues = new Map(summarySpec.map((item) => [item.field, aggregateRows(rows, item.field, item.agg)]));
    return (
      <Space direction="vertical" size={4} style={{ width: "100%" }}>
        <Table<Record<string, unknown>>
          size={props.size as "small" | "middle"}
          rowKey={rowKeyField}
          dataSource={rows}
          columns={columns}
          rowSelection={
            props.selectable
              ? {
                  onChange: (keys, selectedRows) =>
                    emit("selectionChange", { keys: keys as Array<string | number>, rows: selectedRows }),
                }
              : undefined
          }
          loading={Boolean(props.loading)}
          scroll={{ x: (props.scrollX as number | undefined) ?? "max-content" }}
          // 空态文案：显式 emptyText 优先；没配就交给 antd 的 locale（壳语言，project.json#locale）
          locale={{
            emptyText: props.emptyText !== undefined
              ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={String(props.emptyText)} />
              : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} />,
          }}
          summary={
            summarySpec.length === 0
              ? undefined
              : () => (
                  <Table.Summary.Row>
                    <Table.Summary.Cell index={0}>合计</Table.Summary.Cell>
                    {columnNames.map((name, index) => {
                      const spec = summarySpec.find((item) => item.field === name);
                      return (
                        <Table.Summary.Cell key={name} index={index + 1} align={spec ? "right" : undefined}>
                          {spec ? formatSummaryValue(summaryValues.get(name), spec.precision) : null}
                        </Table.Summary.Cell>
                      );
                    })}
                    {rowActions.length > 0 ? <Table.Summary.Cell index={columnNames.length + 1} /> : null}
                  </Table.Summary.Row>
                )
          }
          pagination={
            props.pageSize
              ? { pageSize: props.pageSize as number, size: "small", showSizeChanger: false }
              : false
          }
          onRow={(record) => ({
            onClick: () => emit("rowClick", { row: record }),
            style: { cursor: "pointer" },
          })}
        />
        {notice ? (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {notice}
          </Typography.Text>
        ) : null}
      </Space>
    );
  },
});

export const Descriptions = defineMaterial({
    ...descriptionsContract,
  impl: ({ props }) => {
    const record = (props.record as Record<string, unknown> | undefined) ?? undefined;
    if (!record || Object.keys(record).length === 0) {
      return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未选择记录" />;
    }
    const table = typeof props.resource === "string" ? catalogStore.getTable(props.resource) : undefined;
    const names = (props.columns as string[] | undefined) ?? Object.keys(record);
    const labelMap = (props.columnStyle as Record<string, ColumnStyle> | undefined) ?? {};
    return (
      <AntDescriptions
        bordered={Boolean(props.bordered)}
        size="small"
        column={props.column as number}
        items={names.map((name) => {
          const meta = table?.columns.find((column) => column.name === name);
          return {
            key: name,
            label: (
              <Space size={4}>
                <span>{labelMap[name]?.title ?? name}</span>
                {meta?.primaryKey && props.showPrimaryKey ? <Tag color="gold">PK</Tag> : null}
                {meta?.foreignKey ? <Tag color="cyan">FK</Tag> : null}
              </Space>
            ),
            children: labelMap[name]?.render && labelMap[name]?.render !== "auto"
              ? renderStyledCell(record[name], record, labelMap[name] as ColumnStyle)
              : <ValueCell value={record[name]} column={meta} schema={table?.schema ?? "public"} />,
          };
        })}
      />
    );
  },
});

export const Stat = defineMaterial({
    ...statContract,
  impl: ({ props }) => (
    <Statistic
      title={String(props.title)}
      value={props.value as number | string}
      suffix={props.suffix as string | undefined}
      prefix={props.prefix as string | undefined}
      precision={props.precision as number | undefined}
    />
  ),
});

export const Tags = defineMaterial({
    ...tagsContract,
  impl: ({ props }) => {
    const raw = props.value;
    const items = Array.isArray(raw) ? raw : raw === undefined || raw === null || raw === "" ? [] : [raw];
    if (items.length === 0) return <Typography.Text type="secondary">—</Typography.Text>;
    const max = props.max as number;
    return (
      <Space size={4} wrap>
        {items.slice(0, max).map((item, index) => (
          <Tag key={index} color={props.color as string | undefined}>
            {typeof item === "object" ? truncate(JSON.stringify(item), 24) : String(item)}
          </Tag>
        ))}
        {items.length > max ? <Typography.Text type="secondary">+{items.length - max}</Typography.Text> : null}
      </Space>
    );
  },
});

export const JsonViewer = defineMaterial({
    ...jsonViewerContract,
  impl: ({ props }) => (
    <Space direction="vertical" size={4} style={{ width: "100%" }}>
      {props.label ? <Typography.Text type="secondary">{String(props.label)}</Typography.Text> : null}
      <pre style={{ maxHeight: props.maxHeight as number, overflow: "auto", margin: 0, fontSize: 12 }}>
        {prettyJson(props.value ?? null)}
      </pre>
    </Space>
  ),
});

export const Callout = defineMaterial({
    ...calloutContract,
  impl: ({ props }) => (
    <Alert
      type={props.type as "info"}
      showIcon={Boolean(props.showIcon)}
      message={String(props.message ?? "")}
      description={props.description ? String(props.description) : undefined}
    />
  ),
});

// ---------------------------------------------------------------- v2.3：表单采集（v2.4 字段类型 + 字典 · 任务 I 字段约束）

/** fields 项的实现侧形状（与 dataFormContract 契约保持同步） */
interface FormFieldSpec {
  name: string;
  label?: string;
  required?: boolean;
  type?:
    | "text" | "number" | "date" | "textarea" | "select"
    | "switch" | "checkbox" | "radio"
    | "dateRange" | "datetime" | "time" | "password" | "search"
    | "tags" | "autoComplete" | "rate" | "slider" | "color" | "relation" | "file";
  placeholder?: string;
  options?: Array<{ label: string; value: string | number; color?: string }>;
  dict?: string;
  /** 关系字段：选项来自数据表；多选时值为数组 */
  relation?: {
    dataSource?: string;
    resource: string;
    labelField?: string;
    valueField?: string;
    multiple?: boolean;
    pageSize?: number;
  };
  // 任务 I：字段约束（语义与判据写在 contracts/data.ts 的契约注释里，这里只做渲染与预检）
  min?: number;
  max?: number;
  step?: number;
  precision?: number;
  pattern?: string;
  maxLength?: number;
  unit?: string;
  currency?: string;
  format?: "plain" | "thousands" | "percent";
  requiredIf?: FormCondition;
  visibleIf?: FormCondition;
  /** 静态只读（自动编号、外部回填列） */
  readonly?: boolean;
  /** 联动只读（workflow-binding.md §3 活 1：引擎 rules 的 readonly 效果落这里） */
  readonlyIf?: FormCondition;
}

/** 数字字段是否要走 Intl 口径（三个键都没给 = 保持 v2.8 的裸 InputNumber 行为） */
function numberDisplayOf(field: FormFieldSpec): NumberDisplaySpec | undefined {
  if (field.currency === undefined && field.format === undefined && field.precision === undefined) return undefined;
  return { currency: field.currency, format: field.format, precision: field.precision };
}

/**
 * 字段控件。
 *
 * **必须透传 Form.Item 注入的受控 props**（value/onChange，switch 是 checked/onChange）：
 * Form.Item 只会 clone **直接子元素**并注入这些 props；控件若包一层自定义组件而不透传，
 * 采集值就永远是空（2026-11-01 浏览器实测发现：文本/数字/日期字段提交值全空）。
 */
/**
 * 关系字段控件（DataForm type:"relation"）。
 *
 * 为什么单独组件而不是在 FieldControl 里塞 hook：useList 必须无条件调用，
 * 且只对关系字段生效；把 hook 放在字段分支里会违反 hooks 规则。
 */
function RelationField({ field, ...bind }: { field: FormFieldSpec } & Record<string, unknown>): React.ReactElement {
  const relation = field.relation;
  const { result, query } = useList<BaseRecord>({
    resource: relation?.resource ?? "",
    dataProviderName: relation?.dataSource,
    pagination: { currentPage: 1, pageSize: relation?.pageSize ?? 100, mode: "server" },
    queryOptions: { enabled: Boolean(relation?.resource), refetchOnWindowFocus: false },
  });
  if (!relation) {
    return <Typography.Text type="secondary">请为「{field.label ?? field.name}」配置关系数据表</Typography.Text>;
  }
  const labelField = relation.labelField ?? "name";
  const valueField = relation.valueField ?? "id";
  const options = ((result?.data ?? []) as Array<Record<string, unknown>>).map((row) => ({
    label: String(row[labelField] ?? row[valueField] ?? "—"),
    value: row[valueField] as string | number,
  }));
  return (
    <Select
      mode={relation.multiple === true ? "multiple" : undefined}
      style={{ width: "100%", minWidth: 160 }}
      allowClear
      showSearch
      optionFilterProp="label"
      loading={query.isLoading}
      placeholder={(field.placeholder as string | undefined) ?? `选择${field.label ?? labelField}`}
      options={options}
      {...bind}
    />
  );
}

/** 附件字段（DataForm type:"file"）：上传进服务端附件通道，表单值只存 attachment id。 */
function AttachmentField({ field, ...bind }: { field: FormFieldSpec } & Record<string, unknown>): React.ReactElement {
  const value = typeof bind.value === "string" ? bind.value : "";
  const onChange = bind.onChange as ((id: string) => void) | undefined;
  const disabled = bind.disabled === true;
  const upload = async (file: File): Promise<void> => {
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? "").split(",")[1] ?? "");
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    const response = await fetch(`${getServerUrl().replace(/\/+$/, "")}${commandApiPrefix()}/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(getToken() ? { authorization: `Bearer ${getToken()}` } : {}) },
      body: JSON.stringify({ filename: file.name, mime: file.type || "application/octet-stream", contentBase64: base64 }),
    });
    const body = (await response.json().catch(() => ({}))) as { ok?: boolean; attachment?: { id?: string }; error?: { message?: string } };
    if (!response.ok || body.ok !== true || !body.attachment?.id) throw new Error(body.error?.message ?? "附件上传失败");
    onChange?.(body.attachment.id);
  };
  return (
    <Space direction="vertical" size={4} style={{ width: "100%" }}>
      <Upload
        disabled={disabled}
        showUploadList={false}
        customRequest={async ({ file, onSuccess, onError }) => {
          try { await upload(file as File); onSuccess?.({}, file as File); }
          catch (error) { onError?.(error as Error); }
        }}
      >
        <Button icon={<UploadOutlined />} disabled={disabled}>{value ? "替换附件" : "上传附件"}</Button>
      </Upload>
      {value ? <Typography.Text type="secondary">附件 id：{value}</Typography.Text> : null}
      {field.placeholder ? <Typography.Text type="secondary">{field.placeholder}</Typography.Text> : null}
    </Space>
  );
}

function FieldControl({ field, ...bind }: { field: FormFieldSpec } & Record<string, unknown>): React.ReactElement {
  const type = field.type ?? "text";
  if (type === "relation") {
    return <RelationField field={field} {...bind} />;
  }
  if (type === "file") {
    return <AttachmentField field={field} {...bind} />;
  }
  if (type === "switch") {
    return <Switch checkedChildren={field.placeholder} {...bind} />;
  }
  if (type === "number") {
    const display = numberDisplayOf(field);
    return (
      <InputNumber
        style={{ width: "100%" }}
        placeholder={field.placeholder}
        min={field.min}
        max={field.max}
        step={field.step}
        /*
         * 有 Intl 口径时 precision 不再交给控件：位数的裁判是 `formatForDisplay`
         * （`Intl` 的 minimum/maximumFractionDigits），两处同时设会出现「输入 3.5 显示 3.50
         * 但存的是 3.5」的错位。没给口径时保持原行为。
         */
        precision={display ? undefined : field.precision}
        formatter={
          display
            ? (value: unknown, info: { userTyping?: boolean; input?: string }) =>
                // 正在打字时原样回显，否则每敲一个字符都被重排，光标会跳
                info?.userTyping ? (info.input ?? "") : formatForDisplay(value, display)
            : undefined
        }
        parser={
          display
            ? ((text: string | undefined) => {
                const parsed = parseFromDisplay(text ?? "", display);
                // 解析不出数字 → 空串（控件里显示空、值为 undefined）：不猜 0
                return parsed === undefined ? "" : String(parsed);
              }) as unknown as (displayValue: string | undefined) => number
            : undefined
        }
        suffix={field.unit}
        {...bind}
      />
    );
  }
  if (type === "date") {
    return <DatePicker style={{ width: "100%" }} placeholder={field.placeholder} {...bind} />;
  }
  if (type === "datetime") {
    return <DatePicker showTime style={{ width: "100%" }} placeholder={field.placeholder} {...bind} />;
  }
  if (type === "time") {
    return <TimePicker style={{ width: "100%" }} placeholder={field.placeholder} {...bind} />;
  }
  if (type === "dateRange") {
    return <DatePicker.RangePicker style={{ width: "100%" }} {...bind} />;
  }
  if (type === "password") {
    return <Input.Password placeholder={field.placeholder} maxLength={field.maxLength} {...bind} />;
  }
  if (type === "search") {
    return <Input.Search placeholder={field.placeholder} maxLength={field.maxLength} suffix={field.unit} {...bind} />;
  }
  if (type === "tags") {
    return <Select mode="tags" style={{ width: "100%" }} placeholder={field.placeholder} {...bind} />;
  }
  if (type === "autoComplete") {
    return (
      <AutoComplete
        style={{ width: "100%" }}
        placeholder={field.placeholder}
        options={(field.options ?? []).map((item) => ({ label: item.label, value: item.value }))}
        {...bind}
      />
    );
  }
  if (type === "rate") {
    return <Rate {...bind} />;
  }
  if (type === "slider") {
    return <Slider min={field.min} max={field.max} step={field.step} {...bind} />;
  }
  if (type === "color") {
    return <ColorPicker {...bind} />;
  }
  if (type === "textarea") {
    return <Input.TextArea rows={3} placeholder={field.placeholder} maxLength={field.maxLength} {...bind} />;
  }
  return <Input placeholder={field.placeholder} maxLength={field.maxLength} suffix={field.unit} {...bind} />;
}

/**
 * 预检规则（任务 I）。
 *
 * 这里是**输入框级别**的即时反馈，不是业务裁决：同一个请求发到服务端，
 * `validate` / `decide` 槽与列定义（`numeric(p,s)`、CHECK、NOT NULL）仍然照跑一遍，
 * 把这些键全部删掉，服务端的结论一字不变（verify-authoring 第 5 节断言）。
 */
function rulesOf(field: FormFieldSpec, required: boolean, label: string, readonly = false): Rule[] {
  const rules: Rule[] = [];
  /*
   * 只读字段不挂必填预检：它填不进去又非填不可 = 把提交堵死（用户没有任何出路）。
   * 服务端的 NOT NULL / validate 槽仍是裁判，前端这里只负责不制造死锁。
   */
  if (required && !readonly) {
    rules.push({
      required: true,
      message: field.type === "switch" ? `请打开${label}` : `请填写${label}`,
    });
  }
  if (field.type === "number" && (field.min !== undefined || field.max !== undefined)) {
    rules.push({
      type: "number",
      min: field.min,
      max: field.max,
      message:
        field.min !== undefined && field.max !== undefined
          ? `${label}必须在 ${field.min} 到 ${field.max} 之间`
          : field.min !== undefined
            ? `${label}不得小于 ${field.min}`
            : `${label}不得大于 ${field.max}`,
    });
  }
  if (field.pattern !== undefined) {
    rules.push({ pattern: new RegExp(field.pattern), message: `${label}格式不对` });
  }
  if (field.maxLength !== undefined) {
    // 字符串规则的 max 是**长度**上界（async-validator 的同一键名，按 type 分义）
    rules.push({ type: "string", max: field.maxLength, message: `${label}最多 ${field.maxLength} 个字符` });
  }
  return rules;
}

export const DataForm = defineMaterial({
  ...dataFormContract,
  impl: ({ props, emit }) => {
    const fields = (props.fields as FormFieldSpec[]) ?? [];
    const initialValues = (props.initialValues as Record<string, unknown>) ?? {};
    // 订阅系统骨架快照：字典就绪后 select 选项自动刷新（spec 里只有 dict 引用名）
    useSystem();

    /*
     * 联动（requiredIf / visibleIf）读的是**表单当前值**，不是页面 state。
     * useWatch 订阅整个表单store：值一变就重渲染，条件才不会停在首帧的判定上。
     */
    const [form] = AntForm.useForm();
    const watched = AntForm.useWatch([], form) as Record<string, unknown> | undefined;
    const values = watched ?? initialValues;
    /*
     * initialValues 会被页面 state 驱动（编辑回填、自动编号取号后写回）。antd 只在
     * 首次挂载读它，之后 state 变了表单还是旧值。这里按**内容**比较再 setFieldsValue：
     * 依赖用字符串而不是对象，避免每次渲染的新对象把用户正在输入的值冲掉。
     */
    const initialKey = JSON.stringify(initialValues);
    const appliedInitialKey = useRef(initialKey);
    /*
     * 回填也走 setFieldsValue，会触发 onValuesChange；用这个标记把「程序回填」与
     * 「用户改动」分开，避免页面把刚写进去的值又当 change 事件发一遍（形成回环）。
     */
    const applyingInitial = useRef(false);
    useEffect(() => {
      if (appliedInitialKey.current === initialKey) return;
      appliedInitialKey.current = initialKey;
      applyingInitial.current = true;
      form.setFieldsValue(initialValues);
      applyingInitial.current = false;
    }, [initialKey, form, initialValues]);

    /*
     * 表达式形态的联动条件要 MBEL 内核（与页面 `$expr` 同一个，懒加载）。
     * 含表达式字段的表单在就绪前渲染 loading——**不是**"条件暂不成立"：那样会把字段
     * 藏起来或让人在几毫秒里改了本该只读的格子，看起来像随机行为。
     */
    const kernelReady = useSyncExternalStore(subscribeKernel, isKernelReady, () => false);
    const needsKernel = fields.some(
      (field) =>
        conditionNeedsKernel(field.visibleIf) || conditionNeedsKernel(field.requiredIf) || conditionNeedsKernel(field.readonlyIf),
    );
    useEffect(() => {
      if (needsKernel && !kernelReady) void ensureMbel();
    }, [needsKernel, kernelReady]);

    const optionsOf = (field: FormFieldSpec): Array<{ label: string; value: string | number }> => {
      if (field.type !== "select" && field.type !== "checkbox" && field.type !== "radio" && field.type !== "autoComplete") return [];
      if (field.options && field.options.length > 0) return field.options;
      if (field.dict) {
        return systemStore.dictOptions(field.dict).map((item) => ({ label: item.label, value: item.value }));
      }
      return [];
    };

    /*
     * 联动把「这个字段必填吗」变成随值变化的东西，于是 rc-field-form 的一个死角第一次能被踩到：
     * 它的 Field 没有 componentDidUpdate —— 规则变了**不会重新校验**，字段身上那条旧错误
     * （「请填写备注」）留在 store 里，与事实不符。规则一变就清掉旧错（只清不判，免得刚切
     * 类型就把没碰过的字段标红），下一次提交再按新规则判。
     *
     * 别拿页面上的红字当证据：antd 把错误显示包在 show-help 动效里，无头/不绘制的标签页里
     * 动效卡在 *-start 一帧都走不完（实测：连当前有效的错误也是 height:0 / opacity:0）。
     * 判据是 `form.getFieldError(name)`，红字是否在 DOM 里不是。
     */
    /*
     * 三个联动位（visible / required / readonly）共用一套判定，差别只在**求值失败时朝哪边倒**：
     * 藏字段的代价最大（字段凭空消失，用户填不了也提交不了），所以 visible 出错按「显示」；
     * required / readonly 出错按「不必填 / 可编辑」。三者都朝「不缩小可用性」倒，
     * 代价只是那一条联动不生效——内核未就绪的情况在上面已经拦成 loading，不会走到这里。
     */
    const verdictOf = (condition: FormCondition | undefined): boolean | "error" => {
      const verdict = evaluateFormCondition(condition, values);
      return verdict.error === undefined ? verdict.holds : "error";
    };
    const requiredOf = (field: FormFieldSpec): boolean => {
      if (field.required) return true;
      if (field.requiredIf === undefined) return false;
      return verdictOf(field.requiredIf) === true;
    };
    const readonlyOf = (field: FormFieldSpec): boolean => {
      if (field.readonly) return true;
      if (field.readonlyIf === undefined) return false;
      return verdictOf(field.readonlyIf) === true;
    };
    const visibleOf = (field: FormFieldSpec): boolean => {
      if (field.visibleIf === undefined) return true;
      const verdict = verdictOf(field.visibleIf);
      return verdict === "error" ? true : verdict;
    };

    const visibleFields = fields.filter(visibleOf);
    const ruleShape = visibleFields.map((field) => `${field.name}${requiredOf(field) ? "!" : ""}`).join("|");
    const previousShape = useRef<Record<string, boolean>>({});
    useEffect(() => {
      const next: Record<string, boolean> = {};
      for (const field of visibleFields) next[field.name] = requiredOf(field);
      const changed = [
        ...new Set([...Object.keys(previousShape.current), ...Object.keys(next)]),
      ].filter((name) => previousShape.current[name] !== next[name]);
      previousShape.current = next;
      if (changed.length > 0) form.setFields(changed.map((name) => ({ name, errors: [] })));
    }, [ruleShape]);

    if (needsKernel && !kernelReady) {
      return (
        <div style={{ padding: 24, textAlign: "center" }}>
          <Spin size="small" />{" "}
          <Typography.Text type="secondary">正在加载联动表达式…</Typography.Text>
        </div>
      );
    }
    return (
      <AntForm
        form={form}
        layout={props.layout as "vertical" | "horizontal" | "inline"}
        initialValues={initialValues}
        disabled={Boolean(props.disabled)}
        /*
         * 用户改值时把当前表单值抛给页面，给「表单外」的联动预览用（如编号规则的
         * 模板/示例号实时渲染）。页面 state 不写回就看不到联动——这是表单外的组件
         * 唯一能拿到当前值的通道。没有 change 事件的页面不受影响。
         */
        onValuesChange={(_changed, allValues) => {
          if (applyingInitial.current) return;
          emit("change", { values: allValues });
        }}
        onFinish={(submitted: Record<string, unknown>) => {
          /*
           * 隐藏的字段不进 payload。antd 把值留在 store 里，直接 emit 会把一个
           * 「页面上根本看不见的值」当成用户填的东西写进库——收掉它，
           * 需要它参与写入的表单就不该用 visibleIf 隐藏它。
           */
          const visibleNames = new Set(visibleFields.map((field) => field.name));
          const valuesOut: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(submitted)) {
            if (visibleNames.has(key)) valuesOut[key] = value;
          }
          emit("submit", { values: valuesOut });
        }}
      >
        {visibleFields.map((field) => {
          const label = field.label ?? field.name;
          /*
           * 三个联动位走同一套判定（见上面的 verdictOf）：藏字段已由 visibleFields 做完，
           * 这里只剩「必填吗 / 只读吗」。requiredOf 不能写成「无条件成立」的短路——不先判条件
           * 存不存在，页面上**每个字段都会变必填**（2026-11-02 实测：没写 required 的「比例」带 *）。
           */
          const required = requiredOf(field);
          const readonly = readonlyOf(field);
          const rules = rulesOf(field, required, label, readonly);
          return (
            <AntForm.Item
              key={field.name}
              name={field.name}
              label={label}
              rules={rules.length > 0 ? rules : undefined}
              valuePropName={field.type === "switch" ? "checked" : "value"}
              /*
               * 日期/时间类：表单里存的是**字符串**（submit payload 必须可序列化），
               * 但 antd 的 DatePicker/TimePicker 只接受 dayjs 对象——直接把字符串塞回去会抛
               * `t.year is not a function` 并把整个抽屉打崩（编辑回填时必现）。
               * 这里用 getValueProps 做「存储字符串 → 控件 dayjs」的逆变换。
               */
              getValueProps={
                field.type === "date" || field.type === "datetime"
                  ? (value: unknown) => ({ value: typeof value === "string" && value ? dayjs(value) : (value as never) })
                  : field.type === "time"
                    ? (value: unknown) => ({ value: typeof value === "string" && value ? dayjs(`2000-01-01T${value}`) : (value as never) })
                    : field.type === "dateRange"
                      ? (value: unknown) => ({
                          value: Array.isArray(value) && value[0] && value[1] ? [dayjs(value[0] as string), dayjs(value[1] as string)] : (value as never),
                        })
                      : undefined
              }
              // 日期/时间类：提交值用字符串（submit payload 必须可序列化），不是 Dayjs 对象
              getValueFromEvent={
                field.type === "date" || field.type === "datetime"
                  ? (_: unknown, dateString: string) => (typeof dateString === "string" && dateString ? dateString : undefined)
                  : field.type === "time"
                    ? (_: unknown, timeString: string) => (typeof timeString === "string" && timeString ? timeString : undefined)
                    : field.type === "dateRange"
                      ? (_: unknown, range: [string, string] | undefined) =>
                          Array.isArray(range) && range[0] && range[1] ? range : undefined
                      : undefined
              }
            >
              {field.type === "select" ? (
                <Select
                  style={{ width: "100%" }}
                  placeholder={field.placeholder}
                  allowClear
                  disabled={readonly}
                  options={optionsOf(field)}
                />
              ) : field.type === "checkbox" ? (
                <Checkbox.Group options={optionsOf(field)} disabled={readonly} />
              ) : field.type === "radio" ? (
                <Radio.Group options={optionsOf(field)} disabled={readonly} />
              ) : (
                /*
                 * 只读用控件的 disabled 而不是把控件换成纯文本：值仍留在表单 store 里，
                 * 提交时照样进 payload（只读 = 不能改，不是不提交）。整表 disabled 与字段级
                 * readonly 是两件事——前者连提交按钮都不给点，后者只锁这一格。
                 */
                <FieldControl field={field} disabled={readonly} />
              )}
            </AntForm.Item>
          );
        })}
        <Button type="primary" htmlType="submit">
          {String(props.submitLabel ?? "提交")}
        </Button>
      </AntForm>
    );
  },
});
