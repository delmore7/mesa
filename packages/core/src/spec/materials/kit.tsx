/**
 * v2.8 数据流与录入物料的实现：筛选条 / 批量操作条 / 权限守卫 / 分页 /
 * 导出 / 导入 / 可编辑表格 / 趋势指标 / Markdown / 上传 / 树选择 / 日期范围。
 *
 * 边界（与契约注释一致）：
 *  - 导出/导入都在浏览器内完成（Blob 下载 / FileReader 解析），零网络；
 *  - 上传只取文件元数据，绝不发请求（写入必须走服务端命令管道，铁律 2）；
 *  - 可编辑表格只维护草稿，save/delete 只抛事件。
 */
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  Alert,
  Button,
  DatePicker,
  Empty,
  Input,
  InputNumber,
  Pagination as AntPagination,
  Select,
  Space,
  Spin,
  Statistic,
  Switch,
  Table,
  Tag,
  Typography,
  Upload as AntUpload,
  Transfer as AntTransfer,
  TreeSelect as AntTreeSelect,
} from "antd";
import { ArrowDownOutlined, ArrowUpOutlined, DeleteOutlined, EyeOutlined, InboxOutlined, UploadOutlined } from "@ant-design/icons";
import dayjs, { type Dayjs } from "dayjs";
import { commandApiPrefix } from "../../datasources/proxyProvider.ts";
import { getServerUrl, getToken } from "../../server/config.ts";

import {
  bulkBarContract,
  canContract,
  dateRangePickerContract,
  editableTableContract,
  attachmentButtonContract,
  attachmentPreviewContract,
  exportButtonContract,
  filterBarContract,
  importButtonContract,
  markdownContract,
  paginationContract,
  trendStatContract,
  transferContract,
  treeSelectContract,
  uploadContract,
} from "../contracts/kit.ts";
import { defineMaterial } from "../catalog.ts";
import { mapCsvRows, type CsvMapping } from "../importMapping.ts";
import { rbacStore } from "../../permission/store.ts";
import { iamStore, useIam } from "../../iam/store.ts";
import type { PermissionAction } from "../../permission/model.ts";

const { RangePicker } = DatePicker;

function hasNodes(nodes: unknown): boolean {
  if (Array.isArray(nodes)) return nodes.length > 0;
  return nodes !== undefined && nodes !== null && nodes !== false;
}

// ---------------------------------------------------------------- 筛选条

export const FilterBar = defineMaterial({
  ...filterBarContract,
  impl: ({ props, emit }) => {
    const fields = (props.fields as Array<{
      name: string;
      label?: string;
      type?: "text" | "select" | "date";
      placeholder?: string;
      options?: Array<{ label: string; value: string }>;
    }>) ?? [];
    const [values, setValues] = useState<Record<string, string>>({});
    return (
      <Space wrap size={8} align="start">
        {fields.map((field) => (
          <Space key={field.name} size={4} align="center">
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {field.label ?? field.name}
            </Typography.Text>
            {field.type === "select" ? (
              <Select
                size="small"
                allowClear
                style={{ minWidth: 140 }}
                placeholder={field.placeholder}
                options={field.options ?? []}
                value={values[field.name] || undefined}
                onChange={(next) => setValues((prev) => ({ ...prev, [field.name]: next ?? "" }))}
              />
            ) : field.type === "date" ? (
              <DatePicker
                size="small"
                placeholder={field.placeholder}
                onChange={(date) => setValues((prev) => ({ ...prev, [field.name]: date ? date.format("YYYY-MM-DD") : "" }))}
              />
            ) : (
              <Input
                size="small"
                style={{ width: 160 }}
                placeholder={field.placeholder}
                value={values[field.name] ?? ""}
                onChange={(event) => setValues((prev) => ({ ...prev, [field.name]: event.target.value }))}
              />
            )}
          </Space>
        ))}
        <Button size="small" type="primary" onClick={() => emit("query", { values })}>
          {String(props.submitText ?? "查询")}
        </Button>
        <Button
          size="small"
          onClick={() => {
            setValues({});
            emit("reset");
          }}
        >
          {String(props.resetText ?? "重置")}
        </Button>
      </Space>
    );
  },
});

// ---------------------------------------------------------------- 批量操作条

export const BulkBar = defineMaterial({
  ...bulkBarContract,
  impl: ({ props, emit }) => {
    const count = Number(props.count ?? 0);
    const actions = (props.actions as Array<{ key: string; label: string; danger?: boolean }>) ?? [];
    if (count <= 0) {
      return (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {String(props.emptyText ?? "未选择任何行")}
        </Typography.Text>
      );
    }
    return (
      <Alert
        type="info"
        showIcon
        message={
          <Space size={8} wrap>
            <Typography.Text>
              已选 <Tag color="blue">{count}</Tag> 行
            </Typography.Text>
            {actions.map((action) => (
              <Button
                key={action.key}
                size="small"
                danger={action.danger}
                onClick={() => emit("action", { key: action.key })}
              >
                {action.label}
              </Button>
            ))}
          </Space>
        }
      />
    );
  },
});

// ---------------------------------------------------------------- 权限守卫

/** 解析 "resource:action"；非法写法按 "*:*" 处理（放行，与 rbac fail-open 一致） */
function parsePerm(perm: string): { obj: string; act: PermissionAction } {
  const index = perm.indexOf(":");
  if (index < 0) return { obj: perm, act: "read" };
  const obj = perm.slice(0, index).trim() || "*";
  const act = perm.slice(index + 1).trim();
  if (act === "create" || act === "update" || act === "delete" || act === "read") {
    return { obj, act };
  }
  return { obj, act: "read" };
}

export const Can = defineMaterial({
  ...canContract,
  impl: ({ props, children, slots }) => {
    // 订阅 rbac + iam 快照：策略/身份变化后重新判定
    useSyncExternalStore(rbacStore.subscribe, rbacStore.getSnapshot, rbacStore.getSnapshot);
    useIam();
    const perm = String(props.perm ?? "*:*");
    const { obj, act } = parsePerm(perm);
    // 平台权限码（modu.* / 业务命令码，不含 ":"）走 IAM（支持通配授权）；
    // obj:act 形态保留给既有 rbac 策略（向后兼容）。
    const allowed =
      obj === "*" && act === "read"
        ? true
        : perm.includes(":")
          ? rbacStore.can(obj, act)
          : iamStore.can(perm);
    if (allowed) return <>{children}</>;
    if (props.hide !== false) return null;
    return <>{hasNodes(slots?.fallback) ? slots?.fallback : null}</>;
  },
});

// ---------------------------------------------------------------- 分页

export const Pagination = defineMaterial({
  ...paginationContract,
  impl: ({ props, emit }) => {
    const current = Number(props.current ?? 1);
    const pageSize = Number(props.pageSize ?? 20);
    const total = typeof props.total === "number" && Number.isFinite(props.total) ? props.total : null;
    if (total === null) {
      /*
       * 总数未知 → 不画页码条：页码条需要总页数，而「猜一个页数」就是谎报
       * （roadmap §5.1 的口径：估不出来写星号，界面就显示「共 ? 条」）。
       * 上一页/下一页仍然可用——不知道总数不等于不能继续翻页。
       */
      return (
        <Space size={8}>
          <Button size="small" disabled={current <= 1} onClick={() => emit("change", { current: current - 1, pageSize })}>
            上一页
          </Button>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            第 {current} 页 · 共 ? 条
          </Typography.Text>
          <Button size="small" onClick={() => emit("change", { current: current + 1, pageSize })}>下一页</Button>
        </Space>
      );
    }
    return (
      <AntPagination
        current={current}
        pageSize={pageSize}
        total={total}
        simple={Boolean(props.simple)}
        showSizeChanger={Boolean(props.showSizeChanger)}
        onChange={(next, nextSize) => emit("change", { current: next, pageSize: nextSize })}
        size="small"
      />
    );
  },
});

// ---------------------------------------------------------------- 导出 / 导入

function toCsv(rows: Array<Record<string, unknown>>, columns: string[]): string {
  const escape = (value: unknown): string => {
    const text = value === null || value === undefined ? "" : String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = [columns.map(escape).join(",")];
  for (const row of rows) lines.push(columns.map((column) => escape(row[column])).join(","));
  return lines.join("\n");
}

export const ExportButton = defineMaterial({
  ...exportButtonContract,
  impl: ({ props }) => {
    const rows = (props.rows as Array<Record<string, unknown>>) ?? [];
    const columns =
      (props.columns as string[] | undefined) ??
      (rows.length > 0 ? Object.keys(rows[0] ?? {}) : []);
    return (
      <Button
        size={props.size as "middle"}
        disabled={rows.length === 0}
        onClick={() => {
          const csv = toCsv(rows, columns);
          // 加 BOM，Excel 打开中文不乱码
          const blob = new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          const link = document.createElement("a");
          link.href = url;
          link.download = String(props.filename ?? "export.csv");
          link.click();
          URL.revokeObjectURL(url);
        }}
      >
        {String(props.label ?? "导出")}（{rows.length}）
      </Button>
    );
  },
});

/**
 * 下载附件（2026-11-16）：命令产出 PDF/图片等附件后，页面按 attachmentId 下载。
 *
 * 为什么不能用 <a href>：下载端点只认 `Authorization: Bearer`，裸链接带不上头。
 * 所以这里 fetch 取 blob → 触发保存；文件名优先取响应的 Content-Disposition。
 */
export const AttachmentButton = defineMaterial({
  ...attachmentButtonContract,
  impl: ({ props, emit }) => {
    const attachmentId = String(props.attachmentId ?? "").trim();
    const [busy, setBusy] = useState(false);
    return (
      <Button
        size={props.size as "middle"}
        type={props.type as "default"}
        block={Boolean(props.block)}
        disabled={attachmentId === ""}
        loading={busy}
        onClick={async () => {
          const base = getServerUrl().replace(/\/+$/, "");
          if (!base || !attachmentId) {
            emit("error", { code: "SERVER_NOT_CONFIGURED", message: "未连接 modu server：附件无法下载" });
            return;
          }
          setBusy(true);
          try {
            const headers: Record<string, string> = {};
            const jwt = getToken();
            if (jwt) headers.authorization = `Bearer ${jwt}`;
            const response = await fetch(`${base}/api/attachments/${encodeURIComponent(attachmentId)}`, { headers });
            if (!response.ok) {
              emit("error", { code: `HTTP_${response.status}`, message: "附件下载失败" });
              return;
            }
            // 文件名优先级：显式 props.filename > Content-Disposition > 兜底。
            // 显式配置必须赢：业务上「报价单-Q-777.pdf」比服务端随机文件名有用得多。
            const explicit = String(props.filename ?? "").trim();
            const disposition = response.headers.get("content-disposition") ?? "";
            const matched = /filename\*=UTF-8''([^;]+)/i.exec(disposition) ?? /filename="?([^";]+)"?/i.exec(disposition);
            const filename = explicit !== "" ? explicit : decodeURIComponent(matched?.[1] ?? "download");
            const blob = await response.blob();
            const url = URL.createObjectURL(blob);
            const link = document.createElement("a");
            link.href = url;
            link.download = filename;
            link.click();
            URL.revokeObjectURL(url);
          } catch (error) {
            emit("error", { code: "DOWNLOAD_FAILED", message: error instanceof Error ? error.message : String(error) });
          } finally {
            setBusy(false);
          }
        }}
      >
        {String(props.label ?? "下载附件")}
      </Button>
    );
  },
});

/**
 * 附件预览（2026-11-17）：打印弹窗的「预览」面。与 AttachmentButton 同一条取数路径
 * （带 token fetch → blob），但产物是 objectURL → iframe 内联渲染。
 *
 * 内联类型与服务端 inline 白名单同源（main.ts 下载路由）：pdf + 图片。html/svg/xml
 * 服务端已强制降级 octet-stream（UNSAFE_MIME），这里对齐收紧——其余类型提示下载查看。
 * objectURL 生命周期跟 attachmentId 走：变更/卸载时 revoke，不漏内存。
 */
const INLINE_PREVIEW_MIME = /^(application\/pdf|image\/)/i;

export const AttachmentPreview = defineMaterial({
  ...attachmentPreviewContract,
  impl: ({ props, emit }) => {
    const attachmentId = String(props.attachmentId ?? "").trim();
    const height = Number(props.height ?? 480);
    const emptyText = String(props.emptyText ?? "尚未生成");
    const [state, setState] = useState<{ status: "idle" | "loading" | "ready" | "unsupported"; url?: string; mime?: string }>({ status: "idle" });

    useEffect(() => {
      if (!attachmentId) {
        setState({ status: "idle" });
        return;
      }
      let revoked: string | undefined;
      let alive = true;
      setState({ status: "loading" });
      (async () => {
        const base = getServerUrl().replace(/\/+$/, "");
        if (!base) {
          emit("error", { code: "SERVER_NOT_CONFIGURED", message: "未连接 modu server：附件无法预览" });
          if (alive) setState({ status: "idle" });
          return;
        }
        try {
          const headers: Record<string, string> = {};
          const jwt = getToken();
          if (jwt) headers.authorization = `Bearer ${jwt}`;
          const response = await fetch(`${base}/api/attachments/${encodeURIComponent(attachmentId)}`, { headers });
          if (!response.ok) {
            emit("error", { code: `HTTP_${response.status}`, message: "附件预览失败" });
            if (alive) setState({ status: "idle" });
            return;
          }
          const blob = await response.blob();
          if (!INLINE_PREVIEW_MIME.test(blob.type)) {
            if (alive) setState({ status: "unsupported" });
            return;
          }
          const url = URL.createObjectURL(blob);
          revoked = url;
          if (alive) setState({ status: "ready", url, mime: blob.type });
          else URL.revokeObjectURL(url);
        } catch (error) {
          emit("error", { code: "PREVIEW_FAILED", message: error instanceof Error ? error.message : String(error) });
          if (alive) setState({ status: "idle" });
        }
      })();
      return () => {
        alive = false;
        if (revoked) URL.revokeObjectURL(revoked);
      };
    }, [attachmentId]);

    if (!attachmentId) return <Empty description={emptyText} />;
    if (state.status === "loading") return <div style={{ height, display: "flex", alignItems: "center", justifyContent: "center" }}><Spin /></div>;
    if (state.status === "unsupported") {
      return <Alert type="info" showIcon message="该附件类型不支持内联预览" description="请下载后查看。" />;
    }
    if (state.status !== "ready" || !state.url) return <Empty description={emptyText} />;
    return <iframe title="附件预览" src={state.url} style={{ width: "100%", height, border: "1px solid #f0f0f0", borderRadius: 4 }} />;
  },
});

/** 极简 CSV 解析：支持引号包裹、双引号转义、逗号与换行 */
function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (char !== "\r") cell += char;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  const [header, ...data] = rows;
  if (!header) return [];
  return data
    .filter((line) => line.some((value) => value !== ""))
    .map((line) => Object.fromEntries(header.map((key, index) => [key, line[index] ?? ""])));
}

export const ImportButton = defineMaterial({
  ...importButtonContract,
  impl: ({ props, emit }) => (
    <AntUpload
      accept={String(props.accept ?? ".csv,text/csv")}
      showUploadList={false}
      beforeUpload={(file) => {
        void file.text().then((text) => {
          const parsed = parseCsv(text);
          const mapping = props.mapping as CsvMapping | undefined;
          if (!mapping) {
            emit("import", { rows: parsed, errors: [] });
            return;
          }
          const mapped = mapCsvRows(parsed, mapping);
          emit("import", { rows: mapped.rows, errors: mapped.errors });
        });
        return false; // 不发请求
      }}
    >
      <Button size={props.size as "middle"} icon={<UploadOutlined />}>
        {String(props.label ?? "导入")}
      </Button>
    </AntUpload>
  ),
});

// ---------------------------------------------------------------- 可编辑表格

/** 列声明的实现侧形状（与 contracts/kit.ts 的 editableColumnSchema 同步） */
interface EditableColumnMeta {
  name: string;
  title?: string;
  type: "text" | "number" | "select" | "date" | "switch";
  options?: Array<{ label: string; value: string | number }>;
  required?: boolean;
  readonly?: boolean;
  width?: number;
  align?: "left" | "center" | "right";
  precision?: number;
  unit?: string;
}

/**
 * 列声明归一：字符串（老形状，只有列名）→ 带元数据的列。
 * 老的 `columns: ["名称","数量"]` 一字不改仍然可用，控件落回 text——这正是契约把
 * `z.union([z.string(), z.object(...)])` 而不是直接改对象的原因（向后兼容，不逼存量 spec 迁移）。
 */
function normalizeEditableColumns(raw: unknown): EditableColumnMeta[] {
  const list = Array.isArray(raw) ? raw : [];
  return list.map((item) =>
    typeof item === "string"
      ? { name: item, type: "text" }
      : ({ type: "text", ...(item as Record<string, unknown>) } as EditableColumnMeta),
  );
}

/** 单元格值的「有没有填」口径（与表单的必填预检一致：空串/undefined/null 都算没填） */
function cellFilled(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

/**
 * 只读单元格的展示文本。数字按列声明的 precision 补位并带单位——只读列如果只是把值
 * `String()` 出来，「12.5 元」和「12.50 元」在两张表里会长得不一样，对账的人会以为数变了。
 */
function displayCell(value: unknown, column: EditableColumnMeta): string {
  if (!cellFilled(value)) return "—";
  if (column.type === "switch") return value ? "是" : "否";
  if (column.type === "number") {
    const numeric = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(numeric)) {
      const text = column.precision === undefined ? String(numeric) : numeric.toFixed(column.precision);
      return column.unit ? `${text} ${column.unit}` : text;
    }
  }
  return String(value);
}

export const EditableTable = defineMaterial({
  ...editableTableContract,
  impl: ({ props, emit }) => {
    const columns = normalizeEditableColumns(props.columns);
    const rows = (props.rows as Array<Record<string, unknown>>) ?? [];
    const [draft, setDraft] = useState<Record<string, Record<string, unknown>>>({});
    const [error, setError] = useState<string | null>(null);
    const valueOf = (row: Record<string, unknown>, index: number, column: string): unknown =>
      draft[index]?.[column] ?? row[column];
    const setValue = (index: number, column: string, value: unknown): void =>
      setDraft((prev) => ({ ...prev, [index]: { ...(prev[index] ?? {}), [column]: value } }));
    /*
     * 列级必填预检：缺一格就不抛 save。这不是业务裁决——服务端 NOT NULL / CHECK / 命令的
     * validate 槽仍是唯一裁判；这里只是别让人填完一整行才发现提交被拒。
     */
    const saveRow = (index: number, merged: Record<string, unknown>): void => {
      const missing = columns.filter((column) => column.required && !cellFilled(merged[column.name]));
      if (missing.length > 0) {
        setError(`第 ${index + 1} 行还差：${missing.map((column) => column.title ?? column.name).join("、")}`);
        return;
      }
      setError(null);
      emit("save", { row: merged, index });
    };
    return (
      <Space direction="vertical" size={4} style={{ width: "100%" }}>
      <Table
        size="small"
        rowKey={(_, index) => String(index)}
        dataSource={rows.map((row, index) => ({ ...row, __index: index }))}
        pagination={props.pageSize ? { pageSize: Number(props.pageSize), size: "small" } : false}
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={String(props.emptyText ?? "暂无数据")} /> }}
        columns={[
          ...columns.map((column) => ({
            title: column.title ?? column.name,
            dataIndex: column.name,
            key: column.name,
            width: column.width,
            align: column.align,
            render: (_: unknown, row: Record<string, unknown>) => {
              const index = Number(row.__index);
              const value = valueOf(row, index, column.name);
              /*
               * 只读列渲染成文本而不是「disabled 的输入框」：后者还会收焦点、还会被截图
               * 当成可填字段，且 antd 的 disabled 输入框在粘贴/自动化里仍有被改写的路径。
               */
              if (column.readonly) {
                return <Typography.Text>{displayCell(value, column)}</Typography.Text>;
              }
              if (column.type === "number") {
                return (
                  <InputNumber
                    size="small"
                    style={{ width: "100%" }}
                    value={typeof value === "number" ? value : value === undefined || value === "" ? null : Number(value)}
                    precision={column.precision}
                    addonAfter={column.unit}
                    onChange={(next) => setValue(index, column.name, next ?? undefined)}
                  />
                );
              }
              if (column.type === "select") {
                return (
                  <Select
                    size="small"
                    style={{ width: "100%" }}
                    allowClear
                    value={value === undefined || value === "" ? undefined : (value as string | number)}
                    options={column.options ?? []}
                    onChange={(next) => setValue(index, column.name, next)}
                  />
                );
              }
              if (column.type === "date") {
                // 存字符串（值要能整体序列化进 save 载荷）；DatePicker 只吃 dayjs，进出各转一次
                return (
                  <DatePicker
                    size="small"
                    value={value === undefined || value === "" ? null : dayjs(String(value))}
                    onChange={(_: Dayjs | null, text: string | string[]) => {
                      // 单日期控件实际只来 string；类型放宽到 string[] 是为了跟上 antd 5.29 的
                      // RangePicker 共用签名（不改运行时行为，range 值取第一个）。
                      const next = Array.isArray(text) ? text[0] : text;
                      setValue(index, column.name, next === "" || next === undefined ? undefined : next);
                    }}
                  />
                );
              }
              if (column.type === "switch") {
                return (
                  <Switch size="small" checked={Boolean(value)} onChange={(next) => setValue(index, column.name, next)} />
                );
              }
              return (
                <Input
                  size="small"
                  value={String(value ?? "")}
                  onChange={(event) => setValue(index, column.name, event.target.value)}
                />
              );
            },
          })),
          {
            title: "操作",
            key: "__actions",
            width: 140,
            render: (_: unknown, row: Record<string, unknown>) => {
              const index = Number(row.__index);
              const merged = { ...row, ...(draft[index] ?? {}) };
              delete merged.__index;
              return (
                <Space size={4}>
                  <Button size="small" type="link" onClick={() => saveRow(index, merged)}>
                    保存
                  </Button>
                  <Button size="small" type="link" danger onClick={() => emit("delete", { row: merged, index })}>
                    删除
                  </Button>
                </Space>
              );
            },
          },
        ]}
      />
        {error ? (
          <Typography.Text type="danger" style={{ fontSize: 12 }}>
            {error}
          </Typography.Text>
        ) : null}
      </Space>
    );
  },
});

// ---------------------------------------------------------------- 趋势指标

export const TrendStat = defineMaterial({
  ...trendStatContract,
  impl: ({ props }) => {
    const delta = typeof props.delta === "number" ? props.delta : undefined;
    const inverse = Boolean(props.inverse);
    const good = delta === undefined ? undefined : inverse ? delta <= 0 : delta >= 0;
    const color = good === undefined ? undefined : good ? "#3f8600" : "#cf1322";
    return (
      <Space direction="vertical" size={2}>
        <Statistic
          title={String(props.title ?? "")}
          value={props.value as number | string}
          precision={Number(props.precision ?? 2)}
          suffix={props.suffix ? String(props.suffix) : undefined}
          valueStyle={color ? { color } : undefined}
        />
        {delta === undefined ? null : (
          <Typography.Text style={{ color, fontSize: 12 }}>
            {delta >= 0 ? <ArrowUpOutlined /> : <ArrowDownOutlined />} {Math.abs(delta)}%{" "}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {String(props.deltaLabel ?? "较上期")}
            </Typography.Text>
          </Typography.Text>
        )}
      </Space>
    );
  },
});

// ---------------------------------------------------------------- Markdown

/**
 * 极简 Markdown 渲染器（不引第三方库、不执行 HTML）。
 * 支持：# 标题、**粗体**、`行内代码`、```代码块```、- 列表、> 引用、[链接](url)、空行分段。
 */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index));
    const token = match[0];
    const key = `${keyPrefix}-${match.index}`;
    if (token.startsWith("**")) nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    else if (token.startsWith("`")) nodes.push(<Typography.Text key={key} code>{token.slice(1, -1)}</Typography.Text>);
    else {
      const label = token.slice(1, token.indexOf("]"));
      const href = token.slice(token.indexOf("](") + 2, -1);
      nodes.push(
        <a key={key} href={href} target="_blank" rel="noreferrer noopener">
          {label}
        </a>,
      );
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

function renderMarkdown(source: string): ReactNode[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let listBuffer: string[] = [];
  let codeBuffer: string[] | null = null;

  const flushList = (): void => {
    if (listBuffer.length === 0) return;
    blocks.push(
      <ul key={`ul-${blocks.length}`} style={{ margin: "4px 0", paddingLeft: 20 }}>
        {listBuffer.map((item, index) => (
          <li key={index}>{renderInline(item, `li-${blocks.length}-${index}`)}</li>
        ))}
      </ul>,
    );
    listBuffer = [];
  };

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      if (codeBuffer) {
        blocks.push(
          <pre
            key={`code-${blocks.length}`}
            style={{ background: "#f6f8fa", padding: 10, borderRadius: 6, overflow: "auto", fontSize: 12 }}
          >
            <code>{codeBuffer.join("\n")}</code>
          </pre>,
        );
        codeBuffer = null;
      } else {
        flushList();
        codeBuffer = [];
      }
      continue;
    }
    if (codeBuffer) {
      codeBuffer.push(line);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      listBuffer.push(line.replace(/^\s*[-*]\s+/, ""));
      continue;
    }
    flushList();
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      const level = Math.min(4, heading[1]!.length);
      blocks.push(
        <Typography.Title key={`h-${blocks.length}`} level={level as 1 | 2 | 3 | 4} style={{ margin: "8px 0 4px" }}>
          {renderInline(heading[2]!, `h-${blocks.length}`)}
        </Typography.Title>,
      );
      continue;
    }
    if (line.trim().startsWith(">")) {
      blocks.push(
        <blockquote
          key={`q-${blocks.length}`}
          style={{ borderLeft: "3px solid #d9d9d9", margin: "6px 0", paddingLeft: 10, color: "#555" }}
        >
          {renderInline(line.replace(/^\s*>\s?/, ""), `q-${blocks.length}`)}
        </blockquote>,
      );
      continue;
    }
    if (line.trim() === "") continue;
    blocks.push(
      <Typography.Paragraph key={`p-${blocks.length}`} style={{ margin: "4px 0" }}>
        {renderInline(line, `p-${blocks.length}`)}
      </Typography.Paragraph>,
    );
  }
  flushList();
  return blocks;
}

export const Markdown = defineMaterial({
  ...markdownContract,
  impl: ({ props }) => {
    const source = typeof props.value === "string" ? props.value : "";
    const content = useMemo(() => renderMarkdown(source), [source]);
    if (!source.trim()) {
      return <Typography.Text type="secondary">（空 Markdown）</Typography.Text>;
    }
    return (
      <div style={{ maxHeight: props.maxHeight as number | undefined, overflow: "auto" }}>{content}</div>
    );
  },
});

// ---------------------------------------------------------------- 上传

/** File → base64（不含 data: 前缀）；附件通道 POST body 用 */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

/**
 * 附件预览地址，与 `$computed attachmentUrl` 同一口径：地址来自页面注入，
 * 端口不进 spec。两处必须一致，否则同一份附件在「详情」能看、在上传列表点开却是 404。
 */
function attachmentPreviewUrl(id: unknown): string {
  const value = typeof id === "string" || typeof id === "number" ? String(id).trim() : "";
  if (!value) return "";
  const scope = globalThis as { __MODU_SERVER_URL__?: unknown; __MODU_APP_ID__?: unknown };
  const base = typeof scope.__MODU_SERVER_URL__ === "string" ? scope.__MODU_SERVER_URL__.replace(/\/+$/, "") : "";
  const appId = typeof scope.__MODU_APP_ID__ === "string" ? scope.__MODU_APP_ID__ : "";
  const path = appId
    ? `/api/app/${encodeURIComponent(appId)}/attachments/${encodeURIComponent(value)}`
    : `/api/attachments/${encodeURIComponent(value)}`;
  return `${base}${path}`;
}

/** 上传列表项：server 模式带服务端 id，metadata 模式只带本地文件引用。 */
type UploadItem = {
  uid: string;
  name: string;
  status?: string;
  size?: number;
  type?: string;
  originFileObj?: File;
  id?: string;
  /** antd 只有看到 url 才渲染行尾的预览图标（href 由它生成，点击仍走 onPreview）。 */
  url?: string;
};

export const Upload = defineMaterial({
  ...uploadContract,
  impl: ({ props, emit }) => {
    const [uploading, setUploading] = useState(false);
    // 受控列表：附件 id 必须挂在文件项上，行尾的预览图标才知道打开哪个地址。
    const [fileList, setFileList] = useState<UploadItem[]>([]);
    const serverMode = props.mode === "server";
    const handleFiles = async (files: File[], uids: string[]): Promise<UploadItem[]> => {
      if (!serverMode) {
        // metadata 模式（缺省）：只取元数据，绝不发请求（铁律 2，行为不变）
        emit("change", {
          files: files.map((file) => ({ name: file.name, size: file.size, type: file.type })),
        });
        return files.map((file, index) => ({
          uid: uids[index] ?? `local-${index}`,
          name: file.name,
          size: file.size,
          type: file.type,
          status: "done",
          originFileObj: file,
          url: (() => { try { return URL.createObjectURL(file); } catch { return ""; } })(),
        }));
      }
      // server 模式：经服务端附件通道受控上传（modu 自有存储；权限/大小/审计在服务端，铁律 2 v2.11 ②）
      const base = getServerUrl().replace(/\/+$/, "");
      const prefix = commandApiPrefix().replace(/\/cmd$/, "");
      if (!base) {
        emit("error", { code: "SERVER_NOT_CONFIGURED", message: "未连接 modu server：附件无法上传（用 ?server= 指向 serve）" });
        return [];
      }
      const results: Array<Record<string, unknown>> = [];
      for (const file of files.slice(0, Number(props.maxCount ?? 1))) {
        setUploading(true);
        try {
          const contentBase64 = await fileToBase64(file);
          const headers: Record<string, string> = { "content-type": "application/json" };
          const jwt = getToken();
          if (jwt) headers.authorization = `Bearer ${jwt}`;
          const response = await fetch(`${base}${prefix}/attachments`, {
            method: "POST",
            headers,
            body: JSON.stringify({ filename: file.name, mime: file.type || undefined, contentBase64 }),
          });
          const parsed = (await response.json().catch(() => undefined)) as
            | { ok?: boolean; attachment?: Record<string, unknown>; error?: { code?: string; message?: string } }
            | undefined;
          if (response.ok && parsed?.ok && parsed.attachment) {
            results.push({
              ...parsed.attachment,
              name: parsed.attachment.filename,
              size: parsed.attachment.size,
              type: parsed.attachment.mime,
            });
          } else {
            emit("error", {
              code: parsed?.error?.code ?? `HTTP_${response.status}`,
              message: parsed?.error?.message ?? "附件上传失败",
            });
          }
        } catch (error) {
          emit("error", {
            code: "SERVER_UNREACHABLE",
            message: `附件上传失败：${error instanceof Error ? error.message : String(error)}`,
          });
        } finally {
          setUploading(false);
        }
      }
      if (results.length > 0) emit("change", { files: results });
      return results.map((item, index) => ({
        uid: uids[index] ?? String(item.id ?? index),
        name: String(item.filename ?? item.name ?? "文件"),
        size: Number(item.size ?? 0),
        type: String(item.mime ?? item.type ?? ""),
        status: "done",
        id: String(item.id ?? ""),
        url: attachmentPreviewUrl(item.id),
      }));
    };
    const handleChange = (next: UploadItem[]): void => {
      setFileList(next);
      // 已经带附件 id 的项是回显或刚上传完的，不再重复发请求。
      const pending = next.filter((item) => !item.id && item.status !== "uploading" && item.originFileObj);
      if (pending.length === 0) return;
      setFileList((current) =>
        current.map((item) => (pending.some((p) => p.uid === item.uid) ? { ...item, status: "uploading" } : item)),
      );
      void handleFiles(
        pending.map((item) => item.originFileObj as File),
        pending.map((item) => item.uid),
      ).then((done) => {
        setFileList((current) => [
          ...current.filter((item) => !pending.some((p) => p.uid === item.uid)),
          ...done,
        ]);
      });
    };
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <AntUpload
          accept={props.accept ? String(props.accept) : undefined}
          multiple={Boolean(props.multiple)}
          maxCount={Number(props.maxCount ?? 1)}
          // 不配置 action：beforeUpload 返回 false = antd 不自己发请求；server 模式由这里受控上传
          beforeUpload={() => false}
          fileList={fileList as never}
          onChange={({ fileList: next }) => handleChange(next as UploadItem[])}
          // antd 的 text 列表只在 picture-card 模式给独立预览图标；这里每行自己渲染
          // 预览和删除两个图标按钮，保持普通列表布局的同时，两个操作长得一样。
          showUploadList={false}
        >
          {props.dragger ? (
            <div style={{ padding: 16, border: "1px dashed #d9d9d9", borderRadius: 8, textAlign: "center" }}>
              <p className="ant-upload-drag-icon">
                <InboxOutlined />
              </p>
              <p className="ant-upload-text">{String(props.label ?? "点击或拖拽文件到这里")}</p>
              <p className="ant-upload-hint">
                {props.hint
                  ? String(props.hint)
                  : serverMode
                    ? "文件会随这条记录一起保存"
                    : "只读取文件信息，不会上传文件"}
              </p>
            </div>
          ) : (
            <Button icon={<UploadOutlined />} loading={uploading}>
              {String(props.label ?? "选择文件")}
            </Button>
          )}
        </AntUpload>
        {fileList.length > 0 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {fileList.map((item) => (
              <div
                key={item.uid}
                style={{
                  display: "flex", alignItems: "center", gap: 8,
                  padding: "2px 8px", border: "1px solid #f0f0f0", borderRadius: 6,
                }}
              >
                <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {item.name}
                </span>
                {item.status === "uploading" ? (
                  <span style={{ fontSize: 12, color: "#999" }}>上传中…</span>
                ) : (
                  <>
                    <Button
                      type="text" size="small" title="预览" icon={<EyeOutlined />}
                      disabled={!item.url}
                      onClick={() => { if (item.url) window.open(item.url, "_blank", "noopener,noreferrer"); }}
                    />
                    <Button
                      type="text" size="small" title="删除" icon={<DeleteOutlined />}
                      onClick={() => setFileList((current) => current.filter((x) => x.uid !== item.uid))}
                    />
                  </>
                )}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    );
  },
});

// ---------------------------------------------------------------- 树选择

export const TreeSelect = defineMaterial({
  ...treeSelectContract,
  impl: ({ props, emit }) => {
    const rows = (props.rows as Array<Record<string, unknown>>) ?? [];
    const idField = String(props.idField ?? "id");
    const parentField = String(props.parentField ?? "parentId");
    const labelField = String(props.labelField ?? "name");
    const nodes = useMemo(() => {
      const map = new Map<string, { value: string; title: string; children: unknown[] }>();
      for (const row of rows) {
        const id = String(row[idField] ?? "");
        if (!id) continue;
        map.set(id, { value: id, title: String(row[labelField] ?? id), children: [] });
      }
      const roots: Array<{ value: string; title: string; children: unknown[] }> = [];
      for (const row of rows) {
        const id = String(row[idField] ?? "");
        if (!id) continue;
        const node = map.get(id)!;
        const parentId = row[parentField];
        const parent = parentId === undefined || parentId === null || parentId === "" ? undefined : map.get(String(parentId));
        if (parent) parent.children.push(node);
        else roots.push(node);
      }
      return roots;
    }, [rows, idField, parentField, labelField]);
    const raw = props.value;
    return (
      <AntTreeSelect
        style={{ width: "100%" }}
        treeData={nodes as never}
        value={raw === undefined || raw === null || raw === "" ? undefined : String(raw)}
        placeholder={String(props.placeholder ?? "请选择")}
        allowClear={props.allowClear !== false}
        showSearch={props.showSearch !== false}
        treeNodeFilterProp="title"
        onChange={(next) => emit("change", { value: next })}
      />
    );
  },
});

// ---------------------------------------------------------------- 穿梭框

export const Transfer = defineMaterial({
  ...transferContract,
  impl: ({ props, emit }) => {
    const items = (props.items as Array<{ key: string; title: string; disabled?: boolean }>) ?? [];
    const raw = props.value;
    const value = Array.isArray(raw) ? raw.map(String) : [];
    return (
      <AntTransfer
        dataSource={items.map((item) => ({ key: item.key, title: item.title, disabled: item.disabled }))}
        targetKeys={value}
        titles={
          Array.isArray(props.titles) ? (props.titles as [string, string]) : ["可选", "已选"]
        }
        showSearch={props.showSearch !== false}
        onChange={(next) => emit("change", { value: next as string[] })}
        render={(item) => item.title}
        listStyle={{ width: 240, height: 240 }}
      />
    );
  },
});

// ---------------------------------------------------------------- 日期范围

export const DateRangePicker = defineMaterial({
  ...dateRangePickerContract,
  impl: ({ props, emit }) => {
    const raw = props.value;
    const value = Array.isArray(raw) && raw.length === 2 && raw[0] && raw[1]
      ? ([raw[0], raw[1]] as [string, string])
      : undefined;
    return (
      <RangePicker
        value={value as never}
        allowClear={props.allowClear !== false}
        showTime={Boolean(props.showTime)}
        placeholder={
          Array.isArray(props.placeholder)
            ? (props.placeholder as [string, string])
            : ["开始日期", "结束日期"]
        }
        onChange={(dates) => {
          if (!dates || !dates[0] || !dates[1]) return emit("change", { value: [] });
          const format = props.showTime ? "YYYY-MM-DD HH:mm" : "YYYY-MM-DD";
          emit("change", { value: [(dates[0] as Dayjs).format(format), (dates[1] as Dayjs).format(format)] });
        }}
      />
    );
  },
});
