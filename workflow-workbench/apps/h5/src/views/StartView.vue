<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { FormRenderer } from "@workflow/form-runtime";
import type { FormLookups, ValidationIssue, WorkflowForm } from "@workflow/form-runtime";
import {
  api,
  ApiError,
  createFormLookups,
  getDictionaryItems,
  type DefinitionSummary,
  type DefinitionVersion,
} from "@workflow/client";
import MButton from "../components/MButton.vue";
import MIcon from "../components/MIcon.vue";
import MNavBar from "../components/MNavBar.vue";
import { pushToast } from "../composables/useToast.ts";

interface FormExposed {
  validate: () => ValidationIssue[];
  getSubmission: () => Record<string, unknown>;
}

const route = useRoute();
const router = useRouter();
const key = computed(() => String(route.params.key ?? ""));

const definition = ref<DefinitionSummary | null>(null);
const version = ref<DefinitionVersion | null>(null);
const form = ref<WorkflowForm | null>(null);
const formRef = ref<FormExposed | null>(null);
const formData = ref<Record<string, unknown>>({});

const title = ref("");
const businessKey = ref("");
const settingsOpen = ref(false);

const loading = ref(true);
const loadError = ref("");
const submitting = ref(false);
const actionError = ref("");
const fieldErrors = ref<Record<string, string>>({});

const lookups = computed<FormLookups>(() => {
  const base = createFormLookups();
  return {
    ...base,
    uploadAttachment: async () => {
      throw new Error("附件请在流程发起后，从详情页补充上传");
    },
  };
});

const nodeCount = computed(() => version.value?.definition.nodes.length ?? 0);
const formVersionLabel = computed(() =>
  form.value ? `${form.value.key}@${form.value.version}` : "",
);

let controller: AbortController | null = null;

async function preloadDictionaries(target: WorkflowForm): Promise<void> {
  const codes = new Set<string>();
  for (const schema of Object.values(target.jsonSchema.properties ?? {})) {
    const code = schema["x-wf"]?.dictCode;
    if (code) codes.add(code);
  }
  await Promise.allSettled([...codes].map((code) => getDictionaryItems(code)));
}

async function load(): Promise<void> {
  controller?.abort();
  const abort = new AbortController();
  controller = abort;
  loading.value = true;
  loadError.value = "";
  actionError.value = "";
  fieldErrors.value = {};
  form.value = null;
  version.value = null;
  formData.value = {};

  try {
    const page = await api.listDefinitions(abort.signal);
    const summary = page.items.find((item) => item.key === key.value);
    if (!summary) throw new ApiError(404, "NOT_FOUND", "流程模板不存在或已下线。");
    if (!summary.latestPublishedVersion) {
      throw new ApiError(409, "DEFINITION_NOT_PUBLISHED", "该流程还没有已发布版本，暂时无法发起。");
    }
    definition.value = summary;

    const definitionVersion = await api.getDefinitionVersion(
      summary.key,
      summary.latestPublishedVersion,
      abort.signal,
    );
    if (abort.signal.aborted) return;
    version.value = definitionVersion;

    const reference = definitionVersion.definition.form;
    if (!reference) {
      throw new ApiError(422, "FORM_NOT_PINNED", "该流程版本没有关联表单，无法发起。");
    }
    const formVersion = await api.getFormVersion(reference.key, reference.version, abort.signal);
    if (abort.signal.aborted) return;

    await preloadDictionaries(formVersion.form);
    if (abort.signal.aborted) return;

    form.value = formVersion.form;
    title.value = "";
    businessKey.value = "";
    document.title = `发起 ${summary.name} · Workflow`;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    if (abort.signal.aborted) return;
    loadError.value =
      error instanceof ApiError
        ? error.message
        : error instanceof Error
          ? error.message
          : "无法加载发起表单。";
  } finally {
    if (controller === abort) loading.value = false;
  }
}

function fieldPath(path: string): string {
  const trimmed = path.replace(/^formData\./, "");
  const parts = trimmed.split(/[./]/);
  return parts[parts.length - 1] ?? trimmed;
}

function applyServerErrors(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 422) return false;
  const errors = error.problem?.errors ?? [];
  if (!errors.length) return false;
  const mapped: Record<string, string> = {};
  for (const issue of errors) {
    const field = fieldPath(issue.path);
    if (field && !mapped[field]) mapped[field] = issue.message;
  }
  fieldErrors.value = mapped;
  actionError.value = errors[0]?.message ?? "表单校验未通过。";
  return true;
}

async function submit(): Promise<void> {
  if (!form.value || !version.value || !definition.value || submitting.value) return;
  actionError.value = "";
  fieldErrors.value = {};

  const issues = formRef.value?.validate() ?? [];
  if (issues.length) {
    actionError.value = `请先修正表单：${issues[0]?.message ?? "存在校验错误"}`;
    return;
  }

  const data = formRef.value?.getSubmission() ?? formData.value;
  submitting.value = true;
  try {
    const instance = await api.startInstance({
      definitionKey: definition.value.key,
      definitionVersion: version.value.version,
      title: title.value.trim() || undefined,
      businessKey: businessKey.value.trim() || undefined,
      formData: data,
    });
    pushToast({ tone: "success", title: "已发起", message: "流程已创建，正在打开审批详情。" });
    await router.replace({ name: "instance", params: { id: instance.id } });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return;
    if (applyServerErrors(error)) return;
    actionError.value =
      error instanceof ApiError
        ? error.message
        : error instanceof Error
          ? error.message
          : "发起失败，请重试。";
  } finally {
    submitting.value = false;
  }
}

function back(): void {
  if (window.history.length > 1) router.back();
  else void router.push({ name: "definitions" });
}

watch(key, () => void load(), { immediate: true });

onBeforeUnmount(() => {
  controller?.abort();
});
</script>

<template>
  <div class="start">
    <MNavBar
      :title="definition?.name ?? '发起流程'"
      :subtitle="definition ? '填写申请信息' : ''"
      back
      @back="back"
    />

    <div v-if="loading" class="start-skeleton" aria-label="正在加载发起表单">
      <div class="m-skeleton" style="height: 112px"></div>
      <div class="m-skeleton" style="height: 320px"></div>
    </div>

    <main v-else-if="loadError" class="m-page">
      <div class="start-error">
        <MIcon name="alert-circle" :size="34" />
        <strong>无法发起流程</strong>
        <p>{{ loadError }}</p>
        <div class="start-error__actions">
          <MButton variant="ghost" size="sm" @click="load">重试</MButton>
          <MButton variant="plain" size="sm" @click="back">返回</MButton>
        </div>
      </div>
    </main>

    <main v-else-if="form && definition && version" class="m-page m-page--actionbar">
      <section class="start-hero">
        <span class="start-hero__mark" aria-hidden="true">{{ definition.name.slice(0, 1) }}</span>
        <div class="start-hero__body">
          <h1>{{ definition.name }}</h1>
          <p class="start-hero__lead">
            {{ definition.description || "填写以下信息后提交，流程会按已发布版本进入审批。" }}
          </p>
          <div class="start-hero__chips">
            <span class="m-chip">v{{ version.version }}</span>
            <span v-if="definition.category" class="m-chip">{{ definition.category }}</span>
            <span class="m-chip">{{ nodeCount }} 个节点</span>
          </div>
        </div>
      </section>

      <button
        type="button"
        class="settings-toggle m-press"
        :aria-expanded="settingsOpen"
        @click="settingsOpen = !settingsOpen"
      >
        <span class="settings-toggle__label">
          <MIcon name="file" :size="16" />
          发起设置
          <span>选填</span>
        </span>
        <span class="settings-toggle__value">
          {{ title || businessKey ? "已填写" : "标题、业务单号" }}
          <MIcon :name="settingsOpen ? 'chevron-down' : 'chevron-right'" :size="15" />
        </span>
      </button>

      <section v-if="settingsOpen" class="m-card settings-card">
        <label class="m-label" for="start-title">流程标题</label>
        <input
          id="start-title"
          v-model="title"
          class="m-input"
          type="text"
          maxlength="500"
          placeholder="留空则自动使用表单内容"
        />
        <label class="m-label settings-card__label" for="start-business-key">业务单号</label>
        <input
          id="start-business-key"
          v-model="businessKey"
          class="m-input"
          type="text"
          maxlength="200"
          placeholder="如 EXP-2026-001"
        />
        <p class="m-help">同一流程下业务单号唯一，可用于外部系统对账。</p>
      </section>

      <section class="m-card form-card">
        <header class="form-card__head">
          <div>
            <h2>{{ form.name }}</h2>
            <p>{{ form.description || "字段由流程表单版本决定" }}</p>
          </div>
          <span class="m-chip">v{{ form.version }}</span>
        </header>
        <div class="form-card__body m-form">
          <FormRenderer
            ref="formRef"
            v-model="formData"
            :form="form"
            :lookups="lookups"
            @submit="submit"
          />
        </div>
      </section>

      <p class="start-hint">
        <MIcon name="lock" :size="12" />
        附件需在流程创建后补充；提交后字段权限由服务端审批节点配置决定。
      </p>

      <p v-if="actionError" class="m-error" role="alert">{{ actionError }}</p>
      <ul v-if="Object.keys(fieldErrors).length" class="start-errors">
        <li v-for="(message, field) in fieldErrors" :key="field">
          <code>{{ field }}</code> {{ message }}
        </li>
      </ul>
      <p class="start-form-version">{{ formVersionLabel }}</p>
    </main>

    <div v-if="form && !loadError" class="actionbar">
      <div class="actionbar__inner">
        <MButton variant="plain" :disabled="submitting" @click="back">取消</MButton>
        <MButton variant="primary" block :loading="submitting" @click="submit">
          提交审批
        </MButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
.start {
  min-height: 100dvh;
  background: var(--m-bg);
}

.start-skeleton {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
}

.start-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
  margin-top: 20px;
  padding: 34px 22px;
  border: 1px dashed var(--m-border-strong);
  border-radius: var(--m-radius-lg);
  background: var(--m-surface);
  color: var(--m-text-4);
  text-align: center;
}

.start-error strong {
  color: var(--m-danger-strong);
  font-size: 15px;
}

.start-error p {
  max-width: 280px;
  color: var(--m-text-3);
  font-size: 12.5px;
  line-height: 1.6;
}

.start-error__actions {
  display: flex;
  gap: 8px;
  margin-top: 6px;
}

.start-hero {
  display: flex;
  align-items: flex-start;
  gap: 13px;
}

.start-hero__mark {
  display: grid;
  width: 48px;
  height: 48px;
  flex: none;
  place-items: center;
  border-radius: 15px;
  background: linear-gradient(150deg, var(--m-accent-soft), #e3e9ff);
  color: var(--m-accent-strong);
  font-size: 19px;
  font-weight: 650;
}

.start-hero__body {
  min-width: 0;
}

.start-hero h1 {
  color: var(--m-text);
  font-size: 20px;
  font-weight: 670;
  letter-spacing: -0.03em;
  line-height: 1.3;
}

.start-hero__lead {
  margin-top: 4px;
  color: var(--m-text-3);
  font-size: 12.5px;
  line-height: 1.55;
}

.start-hero__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 9px;
}

.settings-toggle {
  display: flex;
  width: 100%;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 48px;
  padding: 0 14px;
  border: 1px solid var(--m-border);
  border-radius: var(--m-radius);
  background: var(--m-surface);
  color: var(--m-text-2);
  font-size: 13.5px;
  text-align: left;
}

.settings-toggle__label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 550;
}

.settings-toggle__label span {
  color: var(--m-text-4);
  font-size: 11.5px;
  font-weight: 400;
}

.settings-toggle__value {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--m-text-4);
  font-size: 12px;
}

.settings-card {
  padding: 14px;
}

.settings-card__label {
  margin-top: 14px;
}

.form-card {
  overflow: hidden;
}

.form-card__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 14px 14px 11px;
  border-bottom: 1px solid var(--m-border);
}

.form-card__head h2 {
  color: var(--m-text);
  font-size: 14.5px;
  font-weight: 640;
}

.form-card__head p {
  margin-top: 2px;
  color: var(--m-text-3);
  font-size: 11.5px;
  line-height: 1.5;
}

.form-card__body {
  padding: 16px 14px 4px;
}

.start-hint {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--m-radius);
  background: var(--m-surface-2);
  color: var(--m-text-3);
  font-size: 11.5px;
  line-height: 1.55;
}

.start-errors {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 0 4px;
  color: var(--m-danger-strong);
  font-size: 12px;
}

.start-errors code {
  font-family: var(--m-mono);
  font-size: 11px;
}

.start-form-version {
  color: var(--m-text-4);
  font-family: var(--m-mono);
  font-size: 10.5px;
  text-align: right;
}

.actionbar {
  position: fixed;
  z-index: 40;
  right: 0;
  bottom: 0;
  left: 0;
  padding: 9px 14px calc(9px + var(--m-safe-bottom));
  border-top: 1px solid var(--m-border);
  background: rgba(255, 255, 255, 0.96);
  backdrop-filter: blur(16px);
}

.actionbar__inner {
  display: flex;
  max-width: 532px;
  gap: 10px;
  margin: 0 auto;
}

.actionbar__inner :deep(.m-btn--plain) {
  flex: 0 0 96px;
}
</style>
