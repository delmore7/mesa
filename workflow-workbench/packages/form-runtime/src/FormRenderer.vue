<script setup lang="ts">
import { computed, ref, watch } from "vue";
import FormField from "./FormField.vue";
import { evaluateExpression } from "./expression.ts";
import { evaluateRules, type RuleFieldState } from "./rules.ts";
import {
  clearHiddenValues,
  normalizeFieldAccess,
  resolveFieldState,
} from "./rules.ts";
import { issuesByField, validateFormValues } from "./validator.ts";
import type {
  DictionaryMap,
  FieldAccess,
  FieldPermission,
  FieldState,
  FieldUi,
  FormLookups,
  FormRule,
  JsonSchema,
  PersonOption,
  ValidationIssue,
  WorkflowForm,
} from "./types.ts";

const props = withDefaults(
  defineProps<{
    form: WorkflowForm;
    modelValue?: Record<string, unknown>;
    fieldAccess?: Record<string, FieldAccess | FieldPermission>;
    dictionaries?: DictionaryMap;
    people?: PersonOption[];
    lookups?: FormLookups;
    disabled?: boolean;
    locale?: string;
  }>(),
  {
    modelValue: () => ({}),
    fieldAccess: () => ({}),
    dictionaries: () => ({}),
    people: () => [],
    lookups: undefined,
    disabled: false,
    locale: "zh-CN",
  },
);

const emit = defineEmits<{
  (event: "update:modelValue", value: Record<string, unknown>): void;
  (event: "submit", payload: { data: Record<string, unknown> }): void;
  (event: "invalid", issues: ValidationIssue[]): void;
}>();

function clone(value: Record<string, unknown> | undefined): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value ?? {})) as Record<string, unknown>;
}

const data = ref<Record<string, unknown>>(clone(props.modelValue));
const touched = ref<Record<string, boolean>>({});
const submitAttempted = ref(false);

watch(
  () => props.modelValue,
  (value) => {
    if (JSON.stringify(value ?? {}) !== JSON.stringify(data.value)) {
      data.value = clone(value);
    }
  },
  { deep: true },
);

watch(
  data,
  (value) => {
    emit("update:modelValue", clone(value));
  },
  { deep: true },
);

const schemaProperties = computed<Record<string, JsonSchema>>(
  () => props.form.jsonSchema.properties ?? {},
);

const staticRequired = computed(() => new Set(props.form.jsonSchema.required ?? []));

const ruleEvaluation = computed(() =>
  evaluateRules(props.form, data.value, {
    context: { instance: {}, current: {}, vars: {} },
  }),
);

function staticReadonly(ui: FieldUi | undefined): boolean {
  return ui?.readonly === true;
}

const fieldStates = computed<Record<string, FieldState>>(() => {
  const states: Record<string, FieldState> = {};
  for (const key of Object.keys(schemaProperties.value)) {
    const access = props.fieldAccess[key];
    const permission = access && typeof access === "object" ? access : undefined;
    const ui = schemaProperties.value[key]?.["x-wf"];
    const state = resolveFieldState(
      normalizeFieldAccess(access),
      permission,
      ruleEvaluation.value.fields[key],
      staticReadonly(ui),
    );
    // formula 与 description 由渲染器/展示层接管，永远只读。
    if (ui?.formula || ui?.widget === "description") {
      state.readonly = true;
      state.access = "read";
    }
    if (ui?.hidden) state.hidden = true;
    state.required = !state.hidden && (state.required || staticRequired.value.has(key));
    states[key] = state;
  }
  return states;
});

const hiddenKeys = computed(() =>
  Object.entries(fieldStates.value)
    .filter(([, state]) => state.hidden)
    .map(([key]) => key),
);

const clearHidden = computed(() => props.form.settings?.clearHiddenValues !== false);

watch(
  hiddenKeys,
  (keys) => {
    if (!clearHidden.value || !keys.length) return;
    const result = clearHiddenValues(data.value, keys);
    if (result.removed.length) {
      data.value = result.data;
      for (const key of result.removed) delete touched.value[key];
    }
  },
  { immediate: true },
);

watch(
  () => ruleEvaluation.value.fields,
  (fields) => {
    const next = { ...data.value };
    let changed = false;
    for (const [key, state] of Object.entries(fields) as Array<[string, RuleFieldState]>) {
      if (state.hidden || state.value === undefined) continue;
      if (JSON.stringify(next[key]) !== JSON.stringify(state.value)) {
        next[key] = state.value;
        changed = true;
      }
    }
    if (changed) data.value = next;
  },
  { deep: true },
);

// ---------------------------------------------------------------------------
// formula 字段：x-wf.formula 以整表数据求值，结果写回 data（提交时一并带上）。
// ---------------------------------------------------------------------------

const formulaFields = computed<string[]>(() =>
  Object.entries(schemaProperties.value)
    .filter(([, schema]) => schema["x-wf"]?.formula)
    .map(([key]) => key),
);

const formulaEvaluationFailed = ref<Record<string, boolean>>({});

watch(
  [data, formulaFields] as const,
  ([current, keys]) => {
    if (!keys.length) return;
    const next = { ...current };
    let changed = false;
    const failures: Record<string, boolean> = {};
    for (const key of keys) {
      const expression = schemaProperties.value[key]?.["x-wf"]?.formula;
      if (!expression) continue;
      try {
        const value = evaluateExpression(expression, {
          form: current,
          vars: {},
          instance: {},
          current: {},
        });
        if (JSON.stringify(next[key]) !== JSON.stringify(value)) {
          next[key] = value;
          changed = true;
        }
        failures[key] = false;
      } catch {
        failures[key] = true;
      }
    }
    formulaEvaluationFailed.value = failures;
    if (changed) data.value = next;
  },
  { deep: true, immediate: true },
);

const requiredKeys = computed(() => {
  const required = new Set(staticRequired.value);
  for (const [key, state] of Object.entries(fieldStates.value)) {
    if (state.required) required.add(key);
  }
  return [...required];
});

const validation = computed<ValidationIssue[]>(() => {
  const payload = clearHidden.value
    ? clearHiddenValues(data.value, hiddenKeys.value).data
    : data.value;
  return validateFormValues(payload, props.form, { required: requiredKeys.value });
});

const errorsByField = computed(() => issuesByField(validation.value));

const validateOn = computed(() => props.form.settings?.validateOn ?? "blur");

function errorsFor(key: string): ValidationIssue[] {
  if (!submitAttempted.value && !touched.value[key]) return [];
  return errorsByField.value[key] ?? [];
}

function updateField(key: string, value: unknown): void {
  data.value = { ...data.value, [key]: value };
  touched.value = { ...touched.value, [key]: true };
}

function blurField(key: string): void {
  touched.value = { ...touched.value, [key]: true };
}

interface RenderField {
  key: string;
  schema: JsonSchema;
  ui: FieldUi;
  state: FieldState;
  errors: ValidationIssue[];
}

interface RenderItem {
  key: string;
  type: "section" | "row" | "divider";
  title?: string;
  description?: string;
  columns: number;
  fields: RenderField[];
}

function renderField(key: string): RenderField | null {
  const schema = schemaProperties.value[key];
  const state = fieldStates.value[key];
  if (!schema || !state || state.hidden) return null;
  return {
    key,
    schema,
    ui: schema["x-wf"] ?? {},
    state,
    errors: errorsFor(key),
  };
}

const layoutItems = computed<RenderItem[]>(() => {
  const layout = props.form.uiSchema?.layout ?? [];
  const referenced = new Set<string>();
  const items: RenderItem[] = [];

  layout.forEach((item, index) => {
    const fields = (item.fields ?? [])
      .filter((key) => {
        if (referenced.has(key)) return false;
        referenced.add(key);
        return Boolean(schemaProperties.value[key]);
      })
      .map(renderField)
      .filter((field): field is RenderField => field !== null);

    if (item.type === "divider") {
      items.push({
        key: `divider-${index}`,
        type: "divider",
        columns: 1,
        fields: [],
      });
      return;
    }

    if (!fields.length) return;
    items.push({
      key: `${item.type}-${index}`,
      type: item.type === "row" ? "row" : "section",
      title: item.title,
      description: item.description,
      columns: Math.min(Math.max(item.columns ?? (item.type === "row" ? 2 : 2), 1), 4),
      fields,
    });
  });

  const remaining = Object.keys(schemaProperties.value)
    .filter((key) => !referenced.has(key))
    .map(renderField)
    .filter((field): field is RenderField => field !== null);

  if (remaining.length) {
    items.push({
      key: "section-remaining",
      type: "section",
      title: "其他信息",
      columns: 2,
      fields: remaining,
    });
  }

  return items;
});

function validate(): ValidationIssue[] {
  submitAttempted.value = true;
  const issues = validation.value;
  if (issues.length) emit("invalid", issues);
  return issues;
}

function getSubmission(): Record<string, unknown> {
  return clearHidden.value
    ? clearHiddenValues(data.value, hiddenKeys.value).data
    : clone(data.value);
}

function submit(): ValidationIssue[] {
  const issues = validate();
  if (!issues.length) emit("submit", { data: getSubmission() });
  return issues;
}

function reset(value: Record<string, unknown> = {}): void {
  data.value = clone(value);
  touched.value = {};
  submitAttempted.value = false;
}

defineExpose({ validate, submit, getSubmission, reset, getData: () => clone(data.value) });
</script>

<template>
  <div class="wf-form" :lang="locale">
    <template v-for="item in layoutItems" :key="item.key">
      <hr v-if="item.type === 'divider'" class="wf-divider" />
      <section
        v-else
        class="wf-section"
        :class="item.type === 'row' ? 'wf-section--row' : ''"
        :aria-labelledby="item.title ? `${item.key}-title` : undefined"
      >
        <header v-if="item.title || item.description" class="wf-section__header">
          <h3 v-if="item.title" :id="`${item.key}-title`" class="wf-section__title">
            {{ item.title }}
          </h3>
          <p v-if="item.description" class="wf-section__description">{{ item.description }}</p>
        </header>
        <div
          class="wf-grid"
          :class="`wf-grid--${item.columns}`"
          :style="{ '--wf-columns': item.columns }"
        >
          <FormField
            v-for="field in item.fields"
            :key="field.key"
            :field="field.key"
            :schema="field.schema"
            :ui="field.ui"
            :model-value="data[field.key]"
            :access="field.state.access"
            :required="field.state.required"
            :errors="field.errors"
            :people="people"
            :dictionaries="dictionaries"
            :lookups="lookups"
            :columns="item.columns"
            @update:model-value="(value) => updateField(field.key, value)"
            @blur="blurField(field.key)"
          />
        </div>
      </section>
    </template>
  </div>
</template>
