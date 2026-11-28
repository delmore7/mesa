/**
 * 动作物料：把"用户点击"变成 spec 里的动作（事件钩子）。
 */
import { Button as AntButton, DatePicker, Input as AntInput, InputNumber, Select as AntSelect, Space } from "./ui.ts";
import { buttonContract, buttonsContract, inputContract, selectContract } from "../contracts/action.ts";
import { defineMaterial } from "../catalog.ts";

export const Button = defineMaterial({
    ...buttonContract,
  impl: ({ props, emit }) => (
    <AntButton
      type={props.type as "primary"}
      danger={Boolean(props.danger)}
      disabled={Boolean(props.disabled)}
      block={Boolean(props.block)}
      size={props.size as "middle"}
      onClick={() => emit("press", {})}
    >
      {String(props.label)}
    </AntButton>
  ),
});

export const Buttons = defineMaterial({
    ...buttonsContract,
  impl: ({ props, children }) => (
    <Space size={props.gap as number} wrap={Boolean(props.wrap)}>
      {children}
    </Space>
  ),
});

export const Input = defineMaterial({
    ...inputContract,
  impl: ({ props, emit }) => {
    const inputType = String(props.inputType ?? "text");
    const width = props.width ? Number(props.width) : undefined;

    if (inputType === "date") {
      return (
        <DatePicker
          style={width ? { width } : undefined}
          allowClear={Boolean(props.allowClear)}
          disabled={Boolean(props.disabled)}
          placeholder={props.placeholder ? String(props.placeholder) : "选择日期"}
          // 输出 YYYY-MM-DD（与 filterRows 的字典序比较口径一致）
          onChange={(_date, dateString) => emit("change", { value: dateString ?? "" })}
        />
      );
    }
    if (inputType === "number") {
      return (
        <InputNumber
          style={width ? { width } : undefined}
          disabled={Boolean(props.disabled)}
          placeholder={props.placeholder ? String(props.placeholder) : undefined}
          onChange={(next) => emit("change", { value: next ?? "" })}
        />
      );
    }
    return (
      <AntInput
        style={width ? { width } : undefined}
        allowClear={Boolean(props.allowClear)}
        disabled={Boolean(props.disabled)}
        placeholder={props.placeholder ? String(props.placeholder) : undefined}
        value={typeof props.value === "string" ? props.value : ""}
        onChange={(event) => emit("change", { value: event.target.value })}
      />
    );
  },
});

export const Select = defineMaterial({
    ...selectContract,
  impl: ({ props, emit }) => {
    const raw = Array.isArray(props.options) ? props.options : [];
    const options = raw.map((item) =>
      typeof item === "string"
        ? { label: item, value: item }
        : { label: String((item as { label?: unknown }).label ?? ""), value: (item as { value?: unknown }).value },
    );
    return (
      <AntSelect
        style={props.width ? { width: Number(props.width) } : { minWidth: 180 }}
        allowClear={Boolean(props.allowClear)}
        disabled={Boolean(props.disabled)}
        placeholder={props.placeholder ? String(props.placeholder) : "全部"}
        value={(props.value === "" || props.value === null ? undefined : props.value) as string | number | undefined}
        options={options}
        onChange={(next) => emit("change", { value: next ?? "" })}
      />
    );
  },
});
