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
import AppIcon from "../components/AppIcon.vue";
import ErrorState from "../components/ErrorState.vue";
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

const publishedVersion = computed(() => definition.value?.latestPublishedVersion ?? "");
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
    if (!summary) throw new ApiError(404, "NOT_FOUND", "流程定义不存在或已下线。");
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
    document.title = `发起 ${summary.name} · Workflow Workbench`;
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

const draftSaving = ref(false);
const draftLoadedAt = ref<string | null>(null);

async function saveDraft(): Promise<void> {
  if (!definition.value || !form.value || draftSaving.value) return;
  draftSaving.value = true;
  try {
    const data = formRef.value?.getSubmission() ?? {};
    await api.saveInstanceDraft(definition.value.key, {
      title: title.value.trim() || null,
      data,
    });
    pushToast({ tone: "success", title: "草稿已保存", message: "下次进入发起页可继续填写。" });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return;
    pushToast({
      tone: "error",
      title: "草稿保存失败",
      message: error instanceof Error ? error.message : "请稍后重试。",
    });
  } finally {
    draftSaving.value = false;
  }
}

async function loadDraft(): Promise<void> {
  if (!definition.value) return;
  try {
    const page = await api.listInstanceDrafts();
    const draft = page.items.find((item) => item.definitionKey === definition.value?.key);
    if (!draft) {
      pushToast({ tone: "info", title: "没有草稿", message: "该流程暂无暂存内容。" });
      return;
    }
    if (draft.title) title.value = draft.title;
    formData.value = { ...(formData.value ?? {}), ...draft.data };
    draftLoadedAt.value = draft.updatedAt;
    pushToast({ tone: "success", title: "草稿已载入", message: "表单数据已恢复，提交后自动清除。" });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return;
    pushToast({
      tone: "error",
      title: "草稿载入失败",
      message: error instanceof Error ? error.message : "请稍后重试。",
    });
  }
}

async function deleteDraft(): Promise<void> {
  if (!definition.value || draftSaving.value) return;
  if (!window.confirm("删除该流程的暂存草稿？删除后不可恢复。")) return;
  draftSaving.value = true;
  try {
    await api.deleteInstanceDraft(definition.value.key);
    draftLoadedAt.value = null;
    pushToast({ tone: "success", title: "草稿已删除", message: "该流程的暂存内容已清除。" });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return;
    pushToast({
      tone: "error",
      title: "草稿删除失败",
      message: error instanceof Error ? error.message : "请稍后重试。",
    });
  } finally {
    draftSaving.value = false;
  }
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
    pushToast({
      tone: "success",
      title: "已发起",
      message: "流程已创建，正在打开审批详情。",
    });
    await router.push({ name: "instance", params: { id: instance.id } });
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
  void router.push({ name: "definitions" });
}

watch(key, () => void load(), { immediate: true });

onBeforeUnmount(() => {
  controller?.abort();
});
</script>

<template>
  <div class="start">
    <div class="start__breadcrumb">
      <button type="button" class="back-link" @click="back">
        <AppIcon name="arrow-left" :size="15" />
        发起流程
      </button>
      <span class="start__crumb-sep">/</span>
      <span class="start__crumb-current">{{ definition?.name ?? key }}</span>
    </div>

    <div v-if="loading" class="start-skeleton" aria-label="正在加载发起表单">
      <div class="skeleton start-skeleton__header"></div>
      <div class="start-skeleton__grid">
        <div class="skeleton start-skeleton__block"></div>
        <div class="skeleton start-skeleton__side"></div>
      </div>
    </div>

    <div v-else-if="loadError" class="start-error">
      <ErrorState title="无法发起流程" :message="loadError" @retry="load" />
      <button type="button" class="btn btn--sm" @click="back">返回发起流程</button>
    </div>

    <template v-else-if="form && definition && version">
      <header class="start-hero card">
        <div class="start-hero__mark" aria-hidden="true">{{ definition.name.slice(0, 1) }}</div>
        <div class="start-hero__body">
          <p class="start-hero__eyebrow">NEW REQUEST</p>
          <h1>{{ definition.name }}</h1>
          <p class="start-hero__lead">
            {{ definition.description || "填写以下信息后提交，流程会按已发布版本进入审批。" }}
          </p>
          <div class="start-hero__meta">
            <span class="start-hero__chip">v{{ version.version }}</span>
            <span v-if="definition.category" class="start-hero__chip">{{ definition.category }}</span>
            <span class="start-hero__chip">{{ nodeCount }} 个节点</span>
            <span class="start-hero__chip mono">{{ formVersionLabel }}</span>
          </div>
        </div>
      </header>

      <div class="start__grid">
        <section class="start__main card">
          <header class="start__section-head">
            <div>
              <h2>{{ form.name }}</h2>
              <p>{{ form.description || "字段由流程表单版本决定，提交前会做本地与服务端双重校验。" }}</p>
            </div>
            <span class="start__section-tag">v{{ form.version }}</span>
          </header>

          <div class="start__form">
            <FormRenderer
              ref="formRef"
              v-model="formData"
              :form="form"
              :lookups="lookups"
              @submit="submit"
            />
          </div>

          <p class="start__hint">
            <AppIcon name="lock" :size="12" />
            附件需在流程创建后补充；提交后字段权限由服务端审批节点配置决定。
          </p>
        </section>

        <aside class="start__aside">
          <section class="card start__side-card">
            <header class="start__side-head">
              <h3>发起设置</h3>
              <span>选填</span>
            </header>

            <label class="start__label" for="start-title">流程标题</label>
            <input
              id="start-title"
              v-model="title"
              class="start__input"
              type="text"
              maxlength="500"
              placeholder="留空则自动使用表单内容"
            />

            <label class="start__label" for="start-business-key">业务单号</label>
            <input
              id="start-business-key"
              v-model="businessKey"
              class="start__input"
              type="text"
              maxlength="200"
              placeholder="如 EXP-2026-001"
            />
            <p class="start__field-help">同一流程下业务单号唯一，可用于外部系统对账。</p>

            <p v-if="actionError" class="start__error" role="alert">{{ actionError }}</p>

            <ul v-if="Object.keys(fieldErrors).length" class="start__errors">
              <li v-for="(message, field) in fieldErrors" :key="field">
                <code>{{ field }}</code> {{ message }}
              </li>
            </ul>

            <div class="start__actions">
              <button type="button" class="btn" :disabled="submitting" @click="back">取消</button>
              <button type="button" class="btn" :disabled="draftSaving || submitting" @click="saveDraft">
                {{ draftSaving ? "保存中…" : "保存草稿" }}
              </button>
              <button type="button" class="btn" :disabled="submitting" @click="loadDraft">载入草稿</button>
              <button type="button" class="btn btn--danger-ghost" :disabled="draftSaving || submitting" @click="deleteDraft">
                删除草稿
              </button>
              <button
                type="button"
                class="btn btn--primary"
                :disabled="submitting"
                @click="submit"
              >
                {{ submitting ? "提交中…" : "提交审批" }}
              </button>
            </div>

            <p class="start__footnote">
              <AppIcon name="lock" :size="11" />
              服务端会重新校验表单与发起人权限
            </p>
          </section>
        </aside>
      </div>
    </template>
  </div>
</template>

<style scoped>
.start {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.start__breadcrumb {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 22px;
  color: var(--wf-text-3);
  font-size: 11px;
}

.back-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 4px 2px 0;
  border: 0;
  background: transparent;
  color: var(--wf-text-2);
  font-size: 11px;
  cursor: pointer;
}

.back-link:hover {
  color: var(--wf-accent);
}

.start__crumb-sep {
  opacity: 0.45;
}

.start__crumb-current {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.start-hero {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  padding: 20px 22px;
}

.start-hero__mark {
  display: grid;
  width: 46px;
  height: 46px;
  flex: none;
  place-items: center;
  border-radius: 12px;
  background: var(--wf-accent-soft);
  color: var(--wf-accent-strong);
  font-size: 19px;
  font-weight: 650;
}

.start-hero__body {
  min-width: 0;
}

.start-hero__eyebrow {
  color: var(--wf-accent);
  font-family: var(--wf-mono);
  font-size: 8.5px;
  font-weight: 600;
  letter-spacing: 0.14em;
}

.start-hero h1 {
  margin-top: 3px;
  color: var(--wf-text);
  font-size: 22px;
  font-weight: 650;
  letter-spacing: -0.03em;
}

.start-hero__lead {
  margin-top: 5px;
  color: var(--wf-text-3);
  font-size: 12px;
  line-height: 1.6;
}

.start-hero__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 11px;
}

.start-hero__chip {
  padding: 2px 8px;
  border: 1px solid var(--wf-border);
  border-radius: 999px;
  background: var(--wf-surface-2);
  color: var(--wf-text-3);
  font-size: 10px;
}

.start__grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 320px;
  align-items: start;
  gap: 16px;
}

.start__main {
  overflow: hidden;
}

.start__section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 15px 20px 13px;
  border-bottom: 1px solid var(--wf-border);
}

.start__section-head h2 {
  color: var(--wf-text);
  font-size: 14px;
  font-weight: 620;
}

.start__section-head p {
  margin-top: 2px;
  color: var(--wf-text-3);
  font-size: 10.5px;
}

.start__section-tag {
  flex: none;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--wf-surface-2);
  color: var(--wf-text-3);
  font-size: 9.5px;
}

.start__form {
  padding: 20px 20px 6px;
}

.start__hint {
  display: flex;
  align-items: center;
  gap: 5px;
  margin: 0 20px 18px;
  padding: 9px 11px;
  border-radius: 8px;
  background: var(--wf-surface-2);
  color: var(--wf-text-3);
  font-size: 10.5px;
  line-height: 1.5;
}

.start__aside {
  position: sticky;
  top: calc(var(--wf-header-height) + 14px);
}

.start__side-card {
  display: flex;
  flex-direction: column;
  padding: 16px;
}

.start__side-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 4px;
}

.start__side-head h3 {
  color: var(--wf-text);
  font-size: 13px;
  font-weight: 620;
}

.start__side-head span {
  color: var(--wf-text-3);
  font-size: 9.5px;
}

.start__label {
  margin-top: 12px;
  margin-bottom: 5px;
  color: var(--wf-text-2);
  font-size: 10.5px;
  font-weight: 550;
}

.start__input {
  width: 100%;
  height: 36px;
  padding: 0 10px;
  border: 1px solid var(--wf-border-strong);
  border-radius: 8px;
  outline: none;
  background: var(--wf-surface);
  color: var(--wf-text);
  font-size: 12.5px;
}

.start__input:focus {
  border-color: var(--wf-accent);
  box-shadow: 0 0 0 3px var(--wf-accent-ring);
}

.start__field-help {
  margin-top: 5px;
  color: var(--wf-text-3);
  font-size: 9.5px;
  line-height: 1.5;
}

.start__error {
  margin-top: 12px;
  padding: 8px 9px;
  border-radius: 7px;
  background: var(--wf-danger-soft);
  color: var(--wf-danger-strong);
  font-size: 10.5px;
  line-height: 1.5;
}

.start__errors {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 8px;
  color: var(--wf-danger-strong);
  font-size: 10px;
}

.start__errors code {
  font-family: var(--wf-font-mono);
}

.start__actions {
  display: flex;
  gap: 8px;
  margin-top: 16px;
}

.start__actions .btn {
  flex: 1;
}

.start__footnote {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 9px;
  color: var(--wf-text-3);
  font-size: 9px;
  line-height: 1.45;
}

.start-skeleton {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.start-skeleton__header {
  height: 130px;
  border-radius: var(--wf-radius-lg);
}

.start-skeleton__grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 320px;
  gap: 16px;
}

.start-skeleton__block {
  height: 460px;
  border-radius: var(--wf-radius-lg);
}

.start-skeleton__side {
  height: 280px;
  border-radius: var(--wf-radius-lg);
}

.start-error {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 12px;
}

@media (max-width: 1120px) {
  .start__grid,
  .start-skeleton__grid {
    grid-template-columns: minmax(0, 1fr) 290px;
  }
}

@media (max-width: 900px) {
  .start-hero {
    padding: 16px 14px;
    border-radius: 12px;
  }

  .start-hero__mark {
    width: 38px;
    height: 38px;
    font-size: 16px;
  }

  .start-hero h1 {
    font-size: 19px;
  }

  .start__grid,
  .start-skeleton__grid {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .start__aside {
    position: static;
    width: 100%;
  }

  .start__main {
    border-radius: 12px;
  }

  .start__section-head {
    padding: 13px 14px 11px;
  }

  .start__form {
    padding: 14px 14px 0;
  }

  .start__hint {
    margin: 0 14px 14px;
  }

  .start__actions .btn {
    height: 38px;
  }

  .start-skeleton__block {
    height: 380px;
  }
}
</style>
