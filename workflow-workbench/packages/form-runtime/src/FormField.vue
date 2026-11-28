<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  buildOptions,
  displayOptionValue,
  displayPersonValue,
  loadDictionaryOptions,
  loadLookupUsers,
  optionValueAt,
  personIdsFromValue,
  personName,
  personValue,
  sameLookupValue,
  searchLookupUsers,
  toggleRawSelection,
  EMPTY_DISPLAY,
} from "./lookups.ts";
import type {
  DictionaryMap,
  FieldAccess,
  FieldUi,
  FormLookups,
  JsonSchema,
  DetailTableColumn,
  LookupAttachment,
  LookupOption,
  LookupOrgUnit,
  PersonOption,
  SelectOption,
  ValidationIssue,
} from "./types.ts";

const props = withDefaults(
  defineProps<{
    field: string;
    schema: JsonSchema;
    ui?: FieldUi;
    modelValue?: unknown;
    access?: FieldAccess;
    required?: boolean;
    errors?: ValidationIssue[];
    people?: PersonOption[];
    dictionaries?: DictionaryMap;
    lookups?: FormLookups;
    columns?: number;
  }>(),
  {
    ui: () => ({}),
    access: "edit",
    required: false,
    errors: () => [],
    people: () => [],
    dictionaries: () => ({}),
    lookups: undefined,
    columns: 2,
  },
);

const colspan = computed(() =>
  Math.max(
    1,
    Math.min(
      props.ui.widget === "detailTable" ? 2 : (props.ui.colspan ?? 1),
      props.columns,
    ),
  ),
);

const emit = defineEmits<{
  (event: "update:modelValue", value: unknown): void;
  (event: "blur"): void;
}>();

const fileInput = ref<HTMLInputElement | null>(null);
const pickerRef = ref<HTMLElement | null>(null);

const widget = computed(() => {
  if (props.ui.widget) return props.ui.widget;
  if (props.schema.enum) return "select";
  if (props.schema.type === "integer" || props.schema.type === "number") return "number";
  if (props.schema.format === "date") return "date";
  if (props.schema.type === "array") return "attachment";
  if (props.schema.type === "boolean") return "checkbox";
  return "input";
});

const readonly = computed(() => props.access !== "edit" || props.ui.readonly === true);
const multiline = computed(() => widget.value === "textarea");
const isChoiceWidget = computed(
  () => widget.value === "radio" || widget.value === "multiSelect",
);

// ---------------------------------------------------------------------------
// Dictionary-backed options
// ---------------------------------------------------------------------------

const dictionaryOptions = ref<LookupOption[]>([]);
const dictionaryLoading = ref(false);
let dictionaryRequest = 0;

async function loadDictionary(): Promise<void> {
  const code = props.ui.dictCode;
  const lookup = props.lookups?.dictionary;
  if (!code || !lookup || props.ui.options?.length) {
    dictionaryOptions.value = [];
    dictionaryLoading.value = false;
    return;
  }
  const request = ++dictionaryRequest;
  dictionaryLoading.value = true;
  const items = await loadDictionaryOptions(lookup, code);
  if (request !== dictionaryRequest) return;
  dictionaryOptions.value = items;
  dictionaryLoading.value = false;
}

watch(
  () => [props.ui.dictCode, props.lookups?.dictionary, props.ui.options?.length] as const,
  () => {
    void loadDictionary();
  },
  { immediate: true },
);

const legacyDictionaryOptions = computed<LookupOption[]>(() => {
  const code = props.ui.dictCode;
  if (!code) return [];
  return (props.dictionaries[code] ?? []).map((option: SelectOption) => ({
    value: option.value,
    label: option.label,
    disabled: option.disabled,
  }));
});

const options = computed<LookupOption[]>(() =>
  buildOptions(
    props.schema,
    props.ui,
    dictionaryOptions.value.length
      ? dictionaryOptions.value
      : legacyDictionaryOptions.value,
  ),
);

const dictionaryPending = computed(
  () =>
    dictionaryLoading.value &&
    Boolean(props.ui.dictCode) &&
    !props.ui.options?.length &&
    dictionaryOptions.value.length === 0,
);

const selectedOptionIndex = computed(() => {
  const index = options.value.findIndex((option) =>
    sameLookupValue(option.value, props.modelValue),
  );
  return index === -1 ? "" : String(index);
});

// ---------------------------------------------------------------------------
// Person lookups + picker
// ---------------------------------------------------------------------------

const multiplePerson = computed(
  () => props.ui.person?.multiple === true || props.schema.type === "array",
);

const personIds = computed<string[]>(() => personIdsFromValue(props.modelValue));

const personDirectory = ref<Record<string, string>>({});
const personLoading = ref(false);
let personRequest = 0;

const canSearchPeople = computed(() => typeof props.lookups?.searchUsers === "function");
const canFilterPeople = computed(
  () => canSearchPeople.value && typeof props.lookups?.orgUnits === "function",
);
const personOrgUnitId = ref("");
const personOrgUnits = ref<LookupOrgUnit[]>([]);

async function loadPersonOrgUnits(): Promise<void> {
  const load = props.lookups?.orgUnits;
  if (!load) return;
  try {
    const items = await load();
    if (Array.isArray(items)) {
      personOrgUnits.value = items.filter(
        (item) => item && typeof item.id === "string" && typeof item.name === "string",
      );
    }
  } catch {
    personOrgUnits.value = [];
  }
}

onMounted(() => {
  if (canFilterPeople.value) void loadPersonOrgUnits();
});

const personOptions = computed<PersonOption[]>(() => {
  const merged = [...props.people];
  const known = new Set(merged.map((person) => person.id));
  for (const id of personIds.value) {
    if (known.has(id)) continue;
    merged.push({ id, name: personName(id, props.people, personDirectory.value) ?? id });
    known.add(id);
  }
  return merged;
});

const personQuery = ref("");
const personResults = ref<Array<{ id: string; name: string }>>([]);
const personSearchLoading = ref(false);
const personPickerOpen = ref(false);
const personSearchError = ref("");
let personSearchTimer: ReturnType<typeof setTimeout> | undefined;
let personSearchRequest = 0;

async function loadPersonNames(ids: readonly string[]): Promise<void> {
  const lookup = props.lookups?.users;
  const missing = ids.filter(
    (id) => !personName(id, props.people, personDirectory.value),
  );
  if (!lookup || !missing.length) return;
  const request = ++personRequest;
  personLoading.value = true;
  const resolved = await loadLookupUsers(lookup, missing);
  if (request !== personRequest) return;
  personDirectory.value = { ...personDirectory.value, ...resolved };
  personLoading.value = false;
}

watch(
  [personIds, widget, () => props.lookups?.users] as const,
  ([ids, currentWidget]) => {
    if (currentWidget === "person") void loadPersonNames(ids);
  },
  { immediate: true, deep: true },
);

function knownPersonName(id: string): string | undefined {
  return personName(id, props.people, personDirectory.value);
}

const displayValue = computed(() => {
  switch (widget.value) {
    case "select":
    case "radio":
    case "multiSelect":
      if (dictionaryPending.value) return "加载中…";
      return displayOptionValue(options.value, props.modelValue);
    case "person":
      return displayPersonValue(personIds.value, props.people, personDirectory.value, {
        loading: personLoading.value,
        hasLookup: Boolean(props.lookups?.users),
      });
    case "date":
      return stringValue.value || EMPTY_DISPLAY;
    case "dateRange":
      return rangeDisplay;
    case "orgUnit":
      return props.modelValue
        ? Array.isArray(props.modelValue)
          ? props.modelValue.map((id) => orgUnitName(String(id))).join("、")
          : orgUnitName(String(props.modelValue))
        : orgUnitLoading.value
          ? "加载中…"
          : EMPTY_DISPLAY;
    case "checkbox":
      return checkedValue.value ? "是" : "否";
    case "formula":
      return stringValue.value === "" ? EMPTY_DISPLAY : stringValue.value;
    default:
      return stringValue.value || EMPTY_DISPLAY;
  }
});

const stringValue = computed(() => {
  if (props.modelValue === null || props.modelValue === undefined) return "";
  return String(props.modelValue);
});

const numberValue = computed(() => {
  if (typeof props.modelValue === "number") return props.modelValue;
  if (typeof props.modelValue === "string" && props.modelValue.trim() !== "") {
    return Number(props.modelValue);
  }
  return "";
});

const attachments = computed<unknown[]>(() => {
  if (Array.isArray(props.modelValue)) return props.modelValue;
  if (props.modelValue) return [props.modelValue];
  return [];
});

const attachmentDirectory = ref<Record<string, LookupAttachment>>({});
const attachmentUploading = ref(false);
const attachmentError = ref("");

watch(
  [attachments, widget] as const,
  async ([items, currentWidget]) => {
    if (currentWidget !== "attachment" && currentWidget !== "image") return;
    const lookup = props.lookups?.attachments;
    const ids = items
      .map((item) => (typeof item === "string" ? item : ""))
      .filter((id) => id && !attachmentDirectory.value[id]);
    if (!lookup || ids.length === 0) return;
    try {
      const resolved = await lookup([...new Set(ids)]);
      const next = { ...attachmentDirectory.value };
      for (const item of resolved) {
        if (item?.id) next[item.id] = item;
      }
      attachmentDirectory.value = next;
    } catch {
      // Keep raw ids visible when the attachment directory is unavailable.
    }
  },
  { immediate: true, deep: true },
);

// ---------------------------------------------------------------------------
// orgUnit widget: load the org unit directory once
// ---------------------------------------------------------------------------

const orgUnitOptions = ref<LookupOrgUnit[]>([]);
const orgUnitLoading = ref(false);

watch(
  [widget, () => props.lookups?.orgUnits] as const,
  async ([currentWidget, lookup]) => {
    if (currentWidget !== "orgUnit" || !lookup) return;
    orgUnitLoading.value = true;
    try {
      orgUnitOptions.value = await lookup();
    } catch {
      orgUnitOptions.value = [];
    } finally {
      orgUnitLoading.value = false;
    }
  },
  { immediate: true },
);

function orgUnitName(id: string): string {
  return orgUnitOptions.value.find((unit) => unit.id === id)?.name ?? id;
}

// ---------------------------------------------------------------------------
// dateRange / time / checkbox helpers
// ---------------------------------------------------------------------------

const rangeValue = computed<[string, string]>(() => {
  const value = props.modelValue;
  if (Array.isArray(value) && value.length === 2) {
    return [String(value[0] ?? ""), String(value[1] ?? "")];
  }
  const record = value as { start?: unknown; end?: unknown } | null;
  if (record && typeof record === "object") {
    return [String(record.start ?? ""), String(record.end ?? "")];
  }
  return ["", ""];
});

function commitRangeStart(raw: string): void {
  commit([raw, rangeValue.value[1]]);
}

function commitRangeEnd(raw: string): void {
  commit([rangeValue.value[0], raw]);
}

const rangeDisplay = computed(() => {
  const [start, end] = rangeValue.value;
  if (!start && !end) return EMPTY_DISPLAY;
  return `${start || "…"} ~ ${end || "…"}`;
});

const checkedValue = computed(() => props.modelValue === true);

function commitChecked(checked: boolean): void {
  commit(checked);
}

function onTimeInput(event: Event): void {
  commit((event.target as HTMLInputElement).value);
}

function commitOrgUnit(event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  if (props.ui.person?.multiple) {
    const current = Array.isArray(props.modelValue)
      ? (props.modelValue as string[]).filter(Boolean)
      : [];
    commit([...current, value].filter((id, index, list) => list.indexOf(id) === index));
    return;
  }
  commit(value || null);
}

const maxAttachments = computed(
  () => props.ui.attachment?.maxCount ?? props.schema.maxItems ?? 10,
);

const detailColumns = computed<DetailTableColumn[]>(
  () => props.ui.detailTable?.columns ?? [],
);

const detailRows = computed<Array<Record<string, unknown>>>(() =>
  Array.isArray(props.modelValue)
    ? (props.modelValue as Array<Record<string, unknown>>).filter(
        (row) => row && typeof row === "object",
      )
    : [],
);

function commitDetailRows(rows: Array<Record<string, unknown>>): void {
  commit(rows);
}

function addDetailRow(): void {
  commitDetailRows([...detailRows.value, {}]);
}

function removeDetailRow(index: number): void {
  commitDetailRows(detailRows.value.filter((_, current) => current !== index));
}

function setDetailCell(
  index: number,
  column: DetailTableColumn,
  raw: string,
): void {
  const value =
    column.type === "number" ? (raw === "" ? null : Number(raw)) : raw;
  commitDetailRows(
    detailRows.value.map((row, current) =>
      current === index ? { ...row, [column.key]: value } : row,
    ),
  );
}

const maxAttachmentBytes = computed(
  () => (props.ui.attachment?.maxSizeMb ?? 20) * 1024 * 1024,
);

const canAddAttachment = computed(
  () =>
    !readonly.value &&
    !attachmentUploading.value &&
    attachments.value.length < maxAttachments.value,
);

const characterCount = computed(() => [...stringValue.value].length);

const inputId = computed(() => `wf-${props.field.replace(/[^a-zA-Z0-9_-]/g, "-")}`);
const errorId = computed(() => `${inputId.value}-error`);
const helpId = computed(() => `${inputId.value}-help`);
const describedBy = computed(() => {
  const ids: string[] = [];
  if (props.ui.help) ids.push(helpId.value);
  if (props.errors.length) ids.push(errorId.value);
  return ids.length ? ids.join(" ") : undefined;
});

function commit(value: unknown): void {
  emit("update:modelValue", value);
}

function onTextInput(event: Event): void {
  commit((event.target as HTMLInputElement).value);
}

function onNumberInput(event: Event): void {
  const raw = (event.target as HTMLInputElement).value;
  if (raw === "") {
    commit(null);
    return;
  }
  const parsed = Number(raw);
  commit(Number.isFinite(parsed) ? parsed : raw);
}

function onSelect(event: Event): void {
  const index = Number((event.target as HTMLSelectElement).value);
  if (!Number.isInteger(index) || index < 0) {
    commit(null);
    return;
  }
  commit(optionValueAt(options.value, index));
}

function isOptionSelected(value: unknown): boolean {
  return sameLookupValue(value, props.modelValue);
}

function isMultiSelected(value: unknown): boolean {
  return (
    Array.isArray(props.modelValue) &&
    props.modelValue.some((item) => sameLookupValue(item, value))
  );
}

function onMultiChange(value: unknown, selected: boolean): void {
  const current = Array.isArray(props.modelValue) ? props.modelValue : [];
  commit(toggleRawSelection(current, value, selected));
}

// ---------------------------------------------------------------------------
// Person editing
// ---------------------------------------------------------------------------

function onPersonSelect(event: Event): void {
  if (!multiplePerson.value) {
    const value = (event.target as HTMLSelectElement).value;
    commit(value === "" ? null : value);
    return;
  }
  const selected = Array.from((event.target as HTMLSelectElement).selectedOptions).map(
    (option) => option.value,
  );
  commit(selected);
}

function openPersonPicker(): void {
  personPickerOpen.value = true;
  if (!personResults.value.length && !personSearchLoading.value) {
    void runPersonSearch(personQuery.value);
  }
}

function closePersonPicker(): void {
  personPickerOpen.value = false;
}

function onPersonFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget as Node | null;
  if (next && pickerRef.value?.contains(next)) return;
  closePersonPicker();
}

function onPersonQuery(): void {
  personPickerOpen.value = true;
  window.clearTimeout(personSearchTimer);
  personSearchTimer = setTimeout(() => {
    void runPersonSearch(personQuery.value);
  }, 220);
}

async function runPersonSearch(query: string): Promise<void> {
  const search = props.lookups?.searchUsers;
  if (!search) return;
  const request = ++personSearchRequest;
  personSearchLoading.value = true;
  personSearchError.value = "";
  const items = await searchLookupUsers(search, query, personOrgUnitId.value || undefined);
  if (request !== personSearchRequest) return;
  const selected = new Set(personIds.value);
  personResults.value = items.filter((item) => !selected.has(item.id));
  personSearchLoading.value = false;
  if (items.length === 0 && query.trim()) {
    personSearchError.value = "未找到匹配人员";
  }
}

function onPersonOrgChange(): void {
  personResults.value = [];
  personPickerOpen.value = true;
  void runPersonSearch(personQuery.value);
}

function selectPerson(user: { id: string; name: string }): void {
  personDirectory.value = { ...personDirectory.value, [user.id]: user.name };
  const next = multiplePerson.value
    ? toggleRawSelection(personIds.value, user.id, true)
    : [user.id];
  commit(personValue(next.map(String), multiplePerson.value));
  personQuery.value = "";
  personResults.value = [];
  closePersonPicker();
  emit("blur");
}

function removePerson(id: string): void {
  const next = personIds.value.filter((personId) => personId !== id);
  commit(personValue(next, multiplePerson.value));
  emit("blur");
}

function attachmentName(item: unknown): string {
  if (typeof item === "string") return attachmentDirectory.value[item]?.name ?? item;
  if (item && typeof item === "object") {
    const record = item as Record<string, unknown>;
    return String(record.name ?? record.id ?? "附件");
  }
  return String(item);
}

async function downloadAttachment(item: unknown): Promise<void> {
  const id = typeof item === "string" ? item : String((item as { id?: string })?.id ?? "");
  const download = props.lookups?.downloadAttachment;
  if (!id || !download) return;
  attachmentError.value = "";
  try {
    await download(id);
  } catch (reason) {
    attachmentError.value =
      reason instanceof Error ? reason.message : "附件下载失败";
  }
}

async function addFiles(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  if (!files.length) return;
  const upload = props.lookups?.uploadAttachment;
  attachmentError.value = "";
  if (!upload) {
    const next = [...attachments.value];
    for (const file of files) {
      if (next.length >= maxAttachments.value) break;
      next.push(file.name);
    }
    commit(next);
    input.value = "";
    return;
  }
  attachmentUploading.value = true;
  const next = [...attachments.value];
  for (const file of files) {
    if (next.length >= maxAttachments.value) break;
    if (file.size > maxAttachmentBytes.value) {
      attachmentError.value = `「${file.name}」超过 ${props.ui.attachment?.maxSizeMb ?? 20}MB`;
      continue;
    }
    try {
      const uploaded = await upload(file, props.field);
      next.push(uploaded.id);
      attachmentDirectory.value = {
        ...attachmentDirectory.value,
        [uploaded.id]: uploaded,
      };
    } catch (reason) {
      attachmentError.value =
        reason instanceof Error ? reason.message : "附件上传失败";
      break;
    }
  }
  commit(next);
  attachmentUploading.value = false;
  input.value = "";
}

function removeAttachment(index: number): void {
  const next = attachments.value.filter((_, itemIndex) => itemIndex !== index);
  commit(next);
}

onBeforeUnmount(() => {
  window.clearTimeout(personSearchTimer);
});
</script>

<template>
  <div
    class="wf-field"
    :class="{ 'wf-field--wide': colspan > 1, 'wf-field--invalid': errors.length }"
    :style="{ '--wf-colspan': colspan }"
  >
    <label class="wf-label" :for="isChoiceWidget ? undefined : inputId">
      <span class="wf-label__text">
        {{ ui.label ?? schema.title ?? field }}
        <span v-if="required" class="wf-required" aria-hidden="true">*</span>
      </span>
      <span v-if="access === 'read'" class="wf-lock" title="只读字段">只读</span>
    </label>

    <div v-if="access === 'read' || ui.readonly" class="wf-static" :class="{ 'wf-static--multiline': multiline }">
      <template v-if="widget === 'detailTable'">
        <div class="wf-detail wf-detail--readonly">
          <table v-if="detailRows.length">
            <thead>
              <tr>
                <th v-for="column in detailColumns" :key="column.key">{{ column.label }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, rowIndex) in detailRows" :key="rowIndex">
                <td class="wf-detail__mobile-head" :colspan="detailColumns.length">
                  <span class="wf-detail__mobile-title">{{ ui.label ?? "明细" }} {{ rowIndex + 1 }}</span>
                </td>
                <td
                  v-for="column in detailColumns"
                  :key="column.key"
                  :data-label="`${column.label}${column.required ? ' *' : ''}`"
                >
                  {{ row[column.key] === null || row[column.key] === undefined || row[column.key] === "" ? "—" : row[column.key] }}
                </td>
              </tr>
            </tbody>
          </table>
          <span v-else class="wf-muted">—</span>
        </div>
      </template>
      <template v-else-if="widget === 'attachment'">
        <span v-if="!attachments.length" class="wf-muted">—</span>
        <span v-for="(item, index) in attachments" :key="index" class="wf-chip">
          <button
            type="button"
            class="wf-chip__name wf-chip__link"
            :disabled="!lookups?.downloadAttachment"
            @click="downloadAttachment(item)"
          >
            <span class="wf-chip__icon">↗</span>{{ attachmentName(item) }}
          </button>
        </span>
      </template>
      <template v-else-if="widget === 'image'">
        <span v-if="!attachments.length" class="wf-muted">—</span>
        <span v-for="(item, index) in attachments" :key="index" class="wf-chip">
          <button
            type="button"
            class="wf-chip__name wf-chip__link"
            :disabled="!lookups?.downloadAttachment"
            @click="downloadAttachment(item)"
          >
            <span class="wf-chip__icon">▣</span>{{ attachmentName(item) }}
          </button>
        </span>
      </template>
      <template v-else-if="widget === 'description'">
        <p class="wf-description">{{ ui.placeholder ?? ui.help ?? stringValue ?? "" }}</p>
      </template>
      <template v-else>{{ displayValue }}</template>
    </div>

    <template v-else>
      <textarea
        v-if="widget === 'textarea'"
        :id="inputId"
        class="wf-control wf-textarea"
        :value="stringValue"
        :placeholder="ui.placeholder"
        :maxlength="schema.maxLength"
        :required="required"
        :aria-invalid="errors.length > 0"
        :aria-describedby="describedBy"
        rows="3"
        @input="onTextInput"
        @blur="emit('blur')"
      />
      <div v-else-if="widget === 'select'" class="wf-select-wrap">
        <select
          :id="inputId"
          class="wf-control wf-select"
          :value="selectedOptionIndex"
          :required="required"
          :aria-invalid="errors.length > 0"
          :aria-describedby="describedBy"
          @change="onSelect"
          @blur="emit('blur')"
        >
          <option value="">{{ ui.placeholder ?? "请选择" }}</option>
          <option
            v-for="(option, index) in options"
            :key="index"
            :value="String(index)"
            :disabled="option.disabled"
          >
            {{ option.label }}
          </option>
        </select>
      </div>
      <div
        v-else-if="widget === 'radio'"
        class="wf-choice-group"
        role="radiogroup"
        :aria-invalid="errors.length > 0"
        :aria-describedby="describedBy"
      >
        <label v-for="(option, index) in options" :key="index" class="wf-choice">
          <input
            :id="index === 0 ? inputId : undefined"
            type="radio"
            :name="inputId"
            :value="String(index)"
            :checked="isOptionSelected(option.value)"
            :disabled="option.disabled"
            @change="commit(option.value)"
            @blur="emit('blur')"
          />
          <span>{{ option.label }}</span>
        </label>
        <span v-if="!options.length && dictionaryPending" class="wf-muted">加载中…</span>
      </div>
      <div
        v-else-if="widget === 'multiSelect'"
        class="wf-choice-group"
        role="group"
        :aria-invalid="errors.length > 0"
        :aria-describedby="describedBy"
      >
        <label v-for="(option, index) in options" :key="index" class="wf-choice">
          <input
            type="checkbox"
            :value="String(index)"
            :checked="isMultiSelected(option.value)"
            :disabled="option.disabled"
            @change="onMultiChange(option.value, ($event.target as HTMLInputElement).checked)"
            @blur="emit('blur')"
          />
          <span>{{ option.label }}</span>
        </label>
        <span v-if="!options.length && dictionaryPending" class="wf-muted">加载中…</span>
      </div>
      <div v-else-if="widget === 'person' && canSearchPeople" class="wf-person">
        <div class="wf-person__chips" aria-live="polite">
          <span v-if="!personIds.length" class="wf-muted">尚未选择</span>
          <span v-for="id in personIds" :key="id" class="wf-chip">
            <span class="wf-chip__name">
              {{ knownPersonName(id) ?? (personLoading ? "加载中…" : id) }}
            </span>
            <button
              type="button"
              class="wf-chip__remove"
              :aria-label="`移除 ${knownPersonName(id) ?? id}`"
              @click="removePerson(id)"
            >
              ×
            </button>
          </span>
        </div>
        <label v-if="canFilterPeople" class="wf-org-filter">
          <span>部门</span>
          <select v-model="personOrgUnitId" class="wf-control wf-select" @change="onPersonOrgChange">
            <option value="">全部部门</option>
            <option v-for="unit in personOrgUnits" :key="unit.id" :value="unit.id">
              {{ "　".repeat(unit.depth) }}{{ unit.name }}
            </option>
          </select>
        </label>
        <div ref="pickerRef" class="wf-picker" @focusout="onPersonFocusOut">
          <input
            :id="inputId"
            v-model="personQuery"
            class="wf-control wf-input wf-picker__input"
            type="search"
            autocomplete="off"
            :placeholder="multiplePerson ? '搜索并添加人员' : (ui.placeholder ?? '搜索人员')"
            role="combobox"
            :aria-expanded="personPickerOpen"
            :aria-controls="`${inputId}-options`"
            :aria-describedby="describedBy"
            :aria-required="required"
            @focus="openPersonPicker"
            @input="onPersonQuery"
            @keydown.esc="closePersonPicker"
          />
          <ul
            v-if="personPickerOpen"
            :id="`${inputId}-options`"
            class="wf-picker__menu"
            role="listbox"
          >
            <li v-if="personSearchLoading" class="wf-picker__empty">搜索中…</li>
            <li v-else-if="personSearchError" class="wf-picker__empty">
              {{ personSearchError }}
            </li>
            <li v-else-if="!personResults.length" class="wf-picker__empty">
              {{ personQuery.trim() ? "未找到人员" : "输入姓名搜索人员" }}
            </li>
            <template v-else>
              <li v-for="person in personResults" :key="person.id" role="option">
                <button
                  type="button"
                  class="wf-picker__option"
                  @mousedown.prevent
                  @click="selectPerson(person)"
                >
                  <span>{{ person.name }}</span>
                  <span v-if="multiplePerson" class="wf-picker__add">添加</span>
                </button>
              </li>
            </template>
          </ul>
        </div>
      </div>
      <div v-else-if="widget === 'person'" class="wf-select-wrap">
        <select
          :id="inputId"
          class="wf-control wf-select"
          :class="{ 'wf-select--multiple': multiplePerson }"
          :multiple="multiplePerson"
          :size="multiplePerson ? Math.min(personOptions.length, 4) : undefined"
          :required="required"
          :aria-invalid="errors.length > 0"
          :aria-describedby="describedBy"
          @change="onPersonSelect"
          @blur="emit('blur')"
        >
          <option v-if="!multiplePerson" value="">{{ ui.placeholder ?? "请选择人员" }}</option>
          <option
            v-for="person in personOptions"
            :key="person.id"
            :value="person.id"
            :selected="multiplePerson ? personIds.includes(person.id) : personIds[0] === person.id"
          >
            {{ person.name }}{{ person.subtitle ? ` · ${person.subtitle}` : "" }}
          </option>
        </select>
      </div>
      <div v-else-if="widget === 'detailTable'" class="wf-detail">
        <div v-if="detailColumns.length === 0" class="wf-muted">该明细未配置列。</div>
        <template v-else>
          <div class="wf-detail__scroll">
            <table>
              <thead>
                <tr>
                  <th v-for="column in detailColumns" :key="column.key">
                    {{ column.label }}<span v-if="column.required" class="wf-required">*</span>
                  </th>
                  <th class="wf-detail__action" />
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, rowIndex) in detailRows" :key="rowIndex">
                  <td class="wf-detail__mobile-head" :colspan="detailColumns.length + 1">
                    <span class="wf-detail__mobile-title">{{ ui.label ?? "明细" }} {{ rowIndex + 1 }}</span>
                    <button
                      type="button"
                      class="wf-detail__remove"
                      :aria-label="`删除第 ${rowIndex + 1} 行`"
                      @click="removeDetailRow(rowIndex)"
                    >
                      删除
                    </button>
                  </td>
                  <td
                    v-for="column in detailColumns"
                    :key="column.key"
                    :data-label="`${column.label}${column.required ? ' *' : ''}`"
                  >
                    <select
                      v-if="column.type === 'select'"
                      class="wf-control wf-select"
                      :value="String(row[column.key] ?? '')"
                      :aria-label="column.label"
                      @change="setDetailCell(rowIndex, column, ($event.target as HTMLSelectElement).value)"
                    >
                      <option value="">请选择</option>
                      <option v-for="option in column.options ?? []" :key="option.value" :value="option.value">{{ option.label }}</option>
                    </select>
                    <input
                      v-else
                      class="wf-control wf-input"
                      :type="column.type === 'number' ? 'number' : column.type === 'date' ? 'date' : 'text'"
                      :value="String(row[column.key] ?? '')"
                      :placeholder="column.placeholder"
                      :aria-label="column.label"
                      @input="setDetailCell(rowIndex, column, ($event.target as HTMLInputElement).value)"
                    />
                  </td>
                  <td class="wf-detail__action">
                    <button type="button" class="wf-detail__remove" :aria-label="`删除第 ${rowIndex + 1} 行`" @click="removeDetailRow(rowIndex)">×</button>
                  </td>
                </tr>
                <tr v-if="detailRows.length === 0">
                  <td :colspan="detailColumns.length + 1" class="wf-detail__empty">暂无明细，点击下方添加。</td>
                </tr>
              </tbody>
            </table>
          </div>
          <button type="button" class="wf-detail__add" @click="addDetailRow">+ 添加一行</button>
        </template>
      </div>
      <div v-else-if="widget === 'attachment' || widget === 'image'" class="wf-attachments">
        <div class="wf-attachments__list">
          <span v-if="!attachments.length" class="wf-muted">暂无附件</span>
          <span v-for="(item, index) in attachments" :key="index" class="wf-chip">
            <button
              type="button"
              class="wf-chip__name wf-chip__link"
              :disabled="!lookups?.downloadAttachment"
              @click="downloadAttachment(item)"
            >
              <span class="wf-chip__icon">↗</span>{{ attachmentName(item) }}
            </button>
            <button
              type="button"
              class="wf-chip__remove"
              :aria-label="`移除 ${attachmentName(item)}`"
              @click="removeAttachment(index)"
            >
              ×
            </button>
          </span>
        </div>
        <button
          v-if="canAddAttachment"
          type="button"
          class="wf-upload"
          @click="fileInput?.click()"
        >
          <span class="wf-upload__plus">+</span>
          {{ attachmentUploading ? "上传中…" : "添加附件" }}
          <span class="wf-muted">（最多 {{ maxAttachments }} 个，单个 ≤ {{ ui.attachment?.maxSizeMb ?? 20 }}MB）</span>
        </button>
        <p v-if="attachmentError" class="wf-attachment-error">{{ attachmentError }}</p>
        <input
          ref="fileInput"
          class="wf-hidden-input"
          type="file"
          :accept="widget === 'image' ? (ui.attachment?.accept ?? 'image/*') : ui.attachment?.accept"
          multiple
          @change="addFiles"
        />
      </div>
      <input
        v-else-if="widget === 'number'"
        :id="inputId"
        class="wf-control wf-input wf-input--number"
        type="number"
        :value="numberValue"
        :placeholder="ui.placeholder"
        :min="schema.minimum"
        :max="schema.maximum"
        :step="schema.type === 'integer' ? 1 : 'any'"
        :required="required"
        :aria-invalid="errors.length > 0"
        :aria-describedby="describedBy"
        inputmode="decimal"
        @input="onNumberInput"
        @blur="emit('blur')"
      />
      <div v-else-if="widget === 'dateRange'" class="wf-range">
        <input
          :id="inputId"
          class="wf-control wf-input"
          type="date"
          :value="rangeValue[0]"
          :required="required"
          :aria-invalid="errors.length > 0"
          :aria-describedby="describedBy"
          @change="commitRangeStart(($event.target as HTMLInputElement).value)"
          @blur="emit('blur')"
        />
        <span class="wf-range__sep" aria-hidden="true">~</span>
        <input
          class="wf-control wf-input"
          type="date"
          :value="rangeValue[1]"
          :required="required"
          :aria-invalid="errors.length > 0"
          :aria-describedby="describedBy"
          @change="commitRangeEnd(($event.target as HTMLInputElement).value)"
          @blur="emit('blur')"
        />
      </div>
      <input
        v-else-if="widget === 'time'"
        :id="inputId"
        class="wf-control wf-input"
        type="time"
        :value="stringValue"
        :placeholder="ui.placeholder"
        :required="required"
        :aria-invalid="errors.length > 0"
        :aria-describedby="describedBy"
        @input="onTimeInput"
        @blur="emit('blur')"
      />
      <label v-else-if="widget === 'checkbox'" class="wf-choice" :aria-describedby="describedBy">
        <input
          :id="inputId"
          type="checkbox"
          :checked="checkedValue"
          :required="required"
          :aria-invalid="errors.length > 0"
          @change="commitChecked(($event.target as HTMLInputElement).checked)"
          @blur="emit('blur')"
        />
        <span>{{ ui.placeholder ?? "是" }}</span>
      </label>
      <div v-else-if="widget === 'orgUnit'" class="wf-select-wrap">
        <select
          :id="inputId"
          class="wf-control wf-select"
          :value="Array.isArray(props.modelValue) ? undefined : String(props.modelValue ?? '')"
          :required="required"
          :aria-invalid="errors.length > 0"
          :aria-describedby="describedBy"
          :disabled="orgUnitLoading"
          @change="commitOrgUnit"
          @blur="emit('blur')"
        >
          <option value="">{{ ui.placeholder ?? "请选择部门" }}</option>
          <option v-for="unit in orgUnitOptions" :key="unit.id" :value="unit.id">
            {{ unit.name }}
          </option>
        </select>
        <span v-if="orgUnitLoading" class="wf-muted">加载中…</span>
      </div>
      <p v-else-if="widget === 'description'" class="wf-description wf-description--edit">
        {{ ui.placeholder ?? ui.help ?? stringValue ?? "" }}
      </p>
      <input
        v-else
        :id="inputId"
        class="wf-control wf-input"
        :type="widget === 'date' ? 'date' : 'text'"
        :value="stringValue"
        :placeholder="ui.placeholder"
        :maxlength="widget === 'date' ? undefined : schema.maxLength"
        :required="required"
        :aria-invalid="errors.length > 0"
        :aria-describedby="describedBy"
        @input="onTextInput"
        @blur="emit('blur')"
      />
    </template>

    <div v-if="ui.help || (multiline && schema.maxLength)" class="wf-help-row">
      <p v-if="ui.help" :id="helpId" class="wf-help">{{ ui.help }}</p>
      <span v-if="multiline && schema.maxLength" class="wf-counter">
        {{ characterCount }}/{{ schema.maxLength }}
      </span>
    </div>
    <p v-if="errors.length" :id="errorId" class="wf-error">{{ errors[0]?.message }}</p>
  </div>
</template>
