/**
 * 覆盖与合并（business-logic.md §4）：platform base → vertical → project → params。
 *
 * 来源层只解决「谁的定义优先」；合并语义必须显式——四个算子：
 *   merge    按 id 定位、逐字段覆盖（默认）
 *   replace  整条替换（base 其余字段不保留；sealed 字段仍强制保留 base 值）
 *   extend   在 base 前后插（命令插槽 before/after；judge 规则分支 before/after）
 *   disable  显式关闭某条 base 规则（否则「客户不要这条」只能靠改名绕过）
 *
 * 治理两条（不靠自觉）：
 *   - sealed：base 声明的字段（权限码、幂等键、状态机 initial…）override 不可触碰，
 *     违者记入 mismatches 且**不应用**该字段（SEALED_VIOLATION）；
 *   - 失配检测：override 指向已不存在的 id（OVERRIDE_TARGET_MISSING）/ base 没有的字段
 *     （UNKNOWN_FIELD）→ 出报告，不静默丢弃（§1.4 断言 14）。
 */
import type {
  CommandSpec,
  CommandSlots,
  IntegrationSpec,
  LogicBundle,
  LogicOverrideEntry,
  MismatchReport,
  ResolveLogicResult,
  RuleSpec,
  SlotStep,
  StateMachineSpec,
} from "./types.ts";

/** 工程语义字段：任何 op 都不可覆盖（§3.4.7「把工程语义焊死」） */
const COMMAND_SEALED_DEFAULT = ["permission", "idempotentBy"] as const;
const MACHINE_SEALED_DEFAULT = ["initial"] as const;

export function resolveLogic(base: LogicBundle, overrides: LogicOverrideEntry[]): ResolveLogicResult {
  const rules = new Map<string, RuleSpec>(base.rules.map((rule) => [rule.id, structuredClone(rule)]));
  const machines = new Map<string, StateMachineSpec>(base.machines.map((m) => [m.id, structuredClone(m)]));
  const commands = new Map<string, CommandSpec>(base.commands.map((c) => [c.id, structuredClone(c)]));
  const integrations = new Map<string, IntegrationSpec>(base.integrations.map((i) => [i.id, structuredClone(i)]));
  const disabled = new Set<string>();
  const mismatches: MismatchReport[] = [];

  const tableFor = (kind: LogicOverrideEntry["kind"]):
    | { map: Map<string, unknown>; label: string; sealedDefaults?: readonly string[] }
    | undefined => {
    switch (kind) {
      case "rule":
        return { map: rules as Map<string, unknown>, label: "rule" };
      case "machine":
        return { map: machines as Map<string, unknown>, label: "machine", sealedDefaults: MACHINE_SEALED_DEFAULT };
      case "command":
        return { map: commands as Map<string, unknown>, label: "command", sealedDefaults: COMMAND_SEALED_DEFAULT };
      case "integration":
        return { map: integrations as Map<string, unknown>, label: "integration" };
      default:
        return undefined;
    }
  };

  for (const entry of overrides) {
    const table = tableFor(entry.kind);
    if (!table) continue;
    const id = typeof entry.spec?.id === "string" ? entry.spec.id : "";
    if (!id) {
      mismatches.push({ code: "OVERRIDE_TARGET_MISSING", layer: entry.layer, kind: entry.kind, id: "", message: "覆盖条目缺少 id" });
      continue;
    }

    // disable：目标必须存在；重复 disable 幂等
    if (entry.op === "disable") {
      if (!table.map.has(id)) {
        mismatches.push({
          code: "DISABLE_UNKNOWN",
          layer: entry.layer,
          kind: entry.kind,
          id,
          message: `disable 指向不存在的 base ${table.label}：${id}（base 升级后失配，请检查）`,
        });
        continue;
      }
      disabled.add(id);
      continue;
    }

    const current = table.map.get(id);
    if (!current) {
      mismatches.push({
        code: "OVERRIDE_TARGET_MISSING",
        layer: entry.layer,
        kind: entry.kind,
        id,
        message: `${entry.layer} 层的 ${entry.op} 覆盖指向不存在的 base ${table.label}：${id}`,
      });
      continue;
    }

    // sealed 字段：任何 op 都不许改（改了记 mismatch 且不应用）
    const sealed = new Set<string>([
      ...((current as { sealed?: string[] }).sealed ?? []),
      ...(table.sealedDefaults ?? []),
    ]);
    const overriddenFields = Object.keys(entry.spec).filter((key) => key !== "id" && key !== "override");
    for (const field of overriddenFields) {
      if (sealed.has(field) && !sameValue((current as Record<string, unknown>)[field], entry.spec[field])) {
        mismatches.push({
          code: "SEALED_VIOLATION",
          layer: entry.layer,
          kind: entry.kind,
          id,
          message: `override 试图修改 sealed 字段 ${table.label}.${field}（工程语义，焊死）`,
        });
      }
    }

    if (entry.op === "replace") {
      const replacement = structuredClone(entry.spec) as Record<string, unknown>;
      // sealed 字段保持 base 值（replace 也不豁免）
      for (const field of sealed) {
        if (field in (current as Record<string, unknown>)) {
          replacement[field] = (current as Record<string, unknown>)[field];
        }
      }
      table.map.set(id, replacement as never);
      continue;
    }

    if (entry.op === "extend") {
      applyExtend(current as Record<string, unknown>, entry.spec, id, entry.kind, mismatches, entry.layer);
      continue;
    }

    // merge（默认）：逐字段覆盖，sealed 字段跳过
    const target = current as Record<string, unknown>;
    for (const [field, value] of Object.entries(entry.spec)) {
      if (field === "id" || field === "override") continue;
      if (sealed.has(field) && !sameValue(target[field], value)) continue;
      target[field] = structuredClone(value);
    }
  }

  return {
    bundle: {
      // disable 的 base 条目从 resolved bundle 移除——「不参与求值」是执行语义；
      // 引用它们的 override 由 validateLogic 借助 disabled 集合报 RULE_REF_DISABLED
      rules: [...rules.values()].filter((rule) => !disabled.has(rule.id)),
      machines: [...machines.values()].filter((machine) => !disabled.has(machine.id)),
      commands: [...commands.values()].filter((command) => !disabled.has(command.id)),
      integrations: [...integrations.values()].filter((integration) => !disabled.has(integration.id)),
      // 函数集不参与 override/disable：它是表达式依赖的公共库，随 base 原样带过去
      ...(base.functions ? { functions: structuredClone(base.functions) } : {}),
    },
    disabled,
    mismatches,
  };
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * extend 算子：在 base 列表前后插入。
 *  - 命令插槽：`{ slots: { validate: { after: [...], before: [...] }, compute: { replace: [...] } } }`
 *  - judge 规则：`{ rules: { after: [{when,then}], before: [...] } }`
 */
function applyExtend(
  target: Record<string, unknown>,
  spec: Record<string, unknown>,
  id: string,
  kind: string,
  mismatches: MismatchReport[],
  layer: LogicOverrideEntry["layer"],
): void {
  const slots = spec.slots;
  if (slots !== undefined) {
    const baseSlots = (target.slots ?? {}) as CommandSlots;
    const next: CommandSlots = { ...baseSlots };
    for (const [slotName, patch] of Object.entries(slots as Record<string, unknown>)) {
      const baseList = (next as Record<string, SlotStep[] | undefined>)[slotName] ?? [];
      if (patch !== null && typeof patch === "object" && !Array.isArray(patch)) {
        const p = patch as { before?: SlotStep[]; after?: SlotStep[]; replace?: SlotStep[] };
        if (p.replace) {
          (next as Record<string, SlotStep[]>)[slotName] = structuredClone(p.replace);
          continue;
        }
        (next as Record<string, SlotStep[]>)[slotName] = [
          ...(p.before ?? []).map(cloneStep),
          ...baseList,
          ...(p.after ?? []).map(cloneStep),
        ];
        continue;
      }
      if (Array.isArray(patch)) {
        // extend 语义下给数组 = after（最常见的「再叠一条校验」）
        (next as Record<string, SlotStep[]>)[slotName] = [...baseList, ...(patch as SlotStep[]).map(cloneStep)];
        continue;
      }
      mismatches.push({
        code: "UNKNOWN_FIELD",
        layer,
        kind,
        id,
        message: `extend 的 slots.${slotName} 形态不认识（应为 {before/after/replace} 或数组）`,
      });
    }
    target.slots = next;
  }

  const rules = spec.rules;
  if (rules !== undefined) {
    const baseRules = (target.rules ?? []) as unknown[];
    if (rules !== null && typeof rules === "object" && !Array.isArray(rules)) {
      const p = rules as { before?: unknown[]; after?: unknown[] };
      target.rules = [...(p.before ?? []).map((x) => structuredClone(x)), ...baseRules, ...(p.after ?? []).map((x) => structuredClone(x))];
    } else {
      mismatches.push({ code: "UNKNOWN_FIELD", layer, kind, id, message: "extend 的 rules 形态不认识（应为 {before/after}）" });
    }
  }

  // extend 里出现的普通字段按 merge 处理（除 slots/rules 外）
  for (const [field, value] of Object.entries(spec)) {
    if (field === "id" || field === "override" || field === "slots" || field === "rules") continue;
    target[field] = structuredClone(value);
  }
}

function cloneStep(step: SlotStep): SlotStep {
  return structuredClone(step);
}
