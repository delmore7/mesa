/**
 * 动作物料：把"用户点击"变成 spec 里的动作（事件钩子）。
 */
import { useEffect, useState } from "react";
import { Button as AntButton, DatePicker, Input as AntInput, InputNumber, Select as AntSelect, Space, Tooltip } from "./ui.ts";
import { iamStore, useIam } from "../../iam/store.ts";
import { buttonContract, buttonsContract, inputContract, selectContract } from "../contracts/action.ts";
import { defineMaterial } from "../catalog.ts";

export const Button = defineMaterial({
    ...buttonContract,
  impl: ({ props, emit }) => {
    // 订阅 IAM 快照：登录/授权变化后按钮立即重算可用性（与后端 403 同源）
    useIam();
    const required = Array.isArray(props.requires)
      ? props.requires.map(String)
      : typeof props.requires === "string" && props.requires !== ""
        ? [props.requires]
        : [];
    const denied = required.length > 0 && required.some((code) => !iamStore.can(code));
    if (denied && props.hideWhenDenied) return null;
    const disabled = denied || Boolean(props.disabled);
    const reason = denied
      ? `无权限：${required.filter((code) => !iamStore.can(code)).join("、")}`
      : props.disabled
        ? (props.disabledReason as string | undefined)
        : undefined;
    const button = (
      <AntButton
        type={props.type as "primary"}
        danger={Boolean(props.danger)}
        disabled={disabled}
        block={Boolean(props.block)}
        size={props.size as "middle"}
        onClick={() => emit("press", {})}
      >
        {String(props.label)}
      </AntButton>
    );
    if (!reason) return button;
    return (
      <Tooltip title={reason}>
        <span style={{ display: "inline-block", cursor: disabled ? "not-allowed" : undefined }}>{button}</span>
      </Tooltip>
    );
  },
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
    /*
     * 受控/非受控兼容：老 PageSpec 的 Input 只写了 change 事件、没有 value 绑定；
     * 以前这里渲染 value="" 会让输入框永远空白（用户「输入不了设备码」）。有 value 绑定时
     * 跟随外部状态；没有绑定（undefined）时用组件内部草稿，输入照常显示并照常抛 change。
     */
    const external = typeof props.value === "string" ? props.value : undefined;
    const [inner, setInner] = useState(external ?? "");
    useEffect(() => {
      if (external !== undefined) setInner(external);
    }, [external]);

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
        value={inner}
        onChange={(event) => {
          const next = event.target.value;
          setInner(next);
          emit("change", { value: next });
        }}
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
