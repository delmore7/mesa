/**
 * Pure label/lookup helpers shared by the runtime Vue components and tests.
 * Network failures always degrade to the raw value supplied by the form, so a
 * broken directory or dictionary can never block form rendering.
 */
import type {
  FieldUi,
  FormLookups,
  LookupOption,
  LookupUser,
  PersonOption,
  JsonSchema,
} from "./types.ts";

export const EMPTY_DISPLAY = "—";

export function rawText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) {
    return value.map((item) => rawText(item)).filter(Boolean).join("、");
  }
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/** Compare lookup values without coercing strings and numbers together. */
export function sameLookupValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right) return false;
  if (left === null || right === null) return false;
  if (typeof left === "object") {
    try {
      return JSON.stringify(left) === JSON.stringify(right);
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Build the visible option list. Explicit `x-wf.options` win, then resolved
 * dictionary items, then the schema enum as a last-resort raw fallback.
 */
export function buildOptions(
  schema: JsonSchema,
  ui: FieldUi,
  dictionary: readonly LookupOption[] = [],
): LookupOption[] {
  if (ui.options?.length) {
    return ui.options.map((option) => ({
      value: option.value,
      label: option.label,
      disabled: option.disabled,
    }));
  }
  if (ui.dictCode && dictionary.length) {
    return dictionary.map((option) => ({ ...option }));
  }
  return (schema.enum ?? []).map((value) => ({
    value,
    label: rawText(value),
  }));
}

export function optionLabel(options: readonly LookupOption[], value: unknown): string {
  const match = options.find((option) => sameLookupValue(option.value, value));
  return match?.label ?? rawText(value);
}

/** Read-only rendering for select/radio/multiSelect values. */
export function displayOptionValue(
  options: readonly LookupOption[],
  value: unknown,
): string {
  if (Array.isArray(value)) {
    if (!value.length) return EMPTY_DISPLAY;
    return value.map((item) => optionLabel(options, item)).join("、");
  }
  const text = optionLabel(options, value);
  return text || EMPTY_DISPLAY;
}

/** Raw option value for a DOM index; used to keep submitted values intact. */
export function optionValueAt(
  options: readonly LookupOption[],
  index: number,
): unknown {
  const option = options[index];
  return option === undefined ? null : option.value;
}

/** Add/remove a value without mutating the caller's array. */
export function toggleRawSelection(
  values: readonly unknown[],
  value: unknown,
  selected: boolean,
): unknown[] {
  const without = values.filter((item) => !sameLookupValue(item, value));
  return selected ? [...without, value] : without;
}

export function personIdsFromValue(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== null && item !== undefined && item !== "")
      .map((item) => String(item));
  }
  if (value === null || value === undefined || value === "") return [];
  return [String(value)];
}

export function personValue(ids: readonly string[], multiple: boolean): unknown {
  if (multiple) return [...ids];
  return ids[0] ?? null;
}

export function personName(
  id: string,
  people: readonly PersonOption[],
  resolved: Readonly<Record<string, string>>,
): string | undefined {
  const fromPeople = people.find((person) => person.id === id)?.name;
  return fromPeople ?? resolved[id] ?? undefined;
}

export function displayPersonValue(
  ids: readonly string[],
  people: readonly PersonOption[],
  resolved: Readonly<Record<string, string>>,
  state: { loading: boolean; hasLookup: boolean },
): string {
  if (!ids.length) return EMPTY_DISPLAY;
  const names = ids.map((id) => personName(id, people, resolved));
  if (names.every((name): name is string => Boolean(name))) {
    return names.join("、");
  }
  // Never flash a raw id while the directory request is still in flight.
  if (state.loading && state.hasLookup) return "加载中…";
  return ids
    .map((id, index) => names[index] ?? id)
    .join("、");
}

export async function loadDictionaryOptions(
  dictionary: FormLookups["dictionary"],
  code: string | undefined,
): Promise<LookupOption[]> {
  if (!dictionary || !code) return [];
  try {
    const items = await dictionary(code);
    if (!Array.isArray(items)) return [];
    return items
      .filter(
        (item): item is LookupOption =>
          Boolean(item) && typeof item.label === "string" && item.label.length > 0,
      )
      .map((item) => ({ value: item.value, label: item.label }));
  } catch {
    return [];
  }
}

export async function loadLookupUsers(
  users: FormLookups["users"],
  ids: readonly string[],
): Promise<Record<string, string>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!users || !unique.length) return {};
  try {
    const items = await users(unique);
    if (!Array.isArray(items)) return {};
    const resolved: Record<string, string> = {};
    for (const item of items) {
      if (item && typeof item.id === "string" && typeof item.name === "string") {
        resolved[item.id] = item.name;
      }
    }
    return resolved;
  } catch {
    return {};
  }
}

export async function searchLookupUsers(
  searchUsers: FormLookups["searchUsers"],
  query: string,
  orgUnitId?: string,
): Promise<LookupUser[]> {
  if (!searchUsers) return [];
  try {
    const items = await searchUsers(query.trim(), orgUnitId);
    if (!Array.isArray(items)) return [];
    return items.filter(
      (item): item is LookupUser =>
        Boolean(item) &&
        typeof item.id === "string" &&
        typeof item.name === "string" &&
        item.name.length > 0,
    );
  } catch {
    return [];
  }
}
