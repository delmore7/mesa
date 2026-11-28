<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { FormRenderer } from "@workflow/form-runtime";
import type { FormLookups, ValidationIssue, WorkflowForm } from "@workflow/form-runtime";
import {
  api,
  ApiError,
  createFormLookups,
  definitionLabel,
  downloadAttachment,
  formatDateTime,
  formatRelative,
  getDictionaryItems,
  getUsers,
  searchUsers,
  timelineLabel,
  type AttachmentItem,
  type CcEntry,
  type DefinitionVersion,
  type DirectoryUser,
  type InstanceDetail,
  type InstanceFormResponse,
  type TimelineEntry,
  type TimelinePage,
} from "@workflow/client";
import AppIcon from "../components/AppIcon.vue";
import ErrorState from "../components/ErrorState.vue";
import StatusPill from "../components/StatusPill.vue";
import UserAvatar from "../components/UserAvatar.vue";
import { pushToast } from "../composables/useToast.ts";
import { diffFormData } from "@workflow/form-runtime";
import { session } from "../stores/session.ts";

interface FormExposed {
  validate: () => ValidationIssue[];
  getSubmission: () => Record<string, unknown>;
}

const route = useRoute();
const router = useRouter();
const id = computed(() => String(route.params.id ?? ""));

const detail = ref<InstanceDetail | null>(null);
const formResponse = ref<InstanceFormResponse | null>(null);
const timeline = ref<TimelinePage | null>(null);
const definitionVersion = ref<DefinitionVersion | null>(null);
const definitionName = ref("");

const lookups = computed<FormLookups>(() => createFormLookups(id.value));

const loading = ref(true);
const loadError = ref("");
const formRef = ref<FormExposed | null>(null);
const originalData = ref<Record<string, unknown>>({});

const opinion = ref("");
const rejectTarget = ref("");
const actionError = ref("");
const submitting = ref<"approve" | "reject" | null>(null);

const signOpen = ref(false);
const signMode = ref<"add" | "remove">("add");
const signSelected = ref<DirectoryUser[]>([]);
const signOpinion = ref("");
const signError = ref("");
const signSubmitting = ref(false);
const myApprovedTask = computed(() =>
  detail.value?.tasks.find(
    (task) =>
      task.status === "approved" &&
      (task.actedBy?.id === session.identity?.subject ||
        task.assignee?.id === session.identity?.subject),
  ) ?? null,
);
const removeCandidates = computed(() => {
  if (!detail.value || !pendingTask.value) return [];
  return detail.value.tasks
    .filter(
      (task) =>
        task.nodeId === pendingTask.value?.nodeId &&
        task.status === "pending" &&
        task.assignee &&
        task.assignee.id !== session.identity?.subject,
    )
    .map((task) => ({
      id: task.assignee?.id ?? "",
      name: task.assignee?.name ?? "",
      avatarUrl: null,
      username: null,
      email: null,
      mobile: null,
      status: "active" as const,
      roles: [],
      orgUnits: [],
    }))
    .filter((user) => user.id);
});
const transferOpen = ref(false);
const transferQuery = ref("");
const transferMembers = ref<DirectoryUser[]>([]);
const transferTarget = ref<DirectoryUser | null>(null);
const transferOpinion = ref("");
const transferLoading = ref(false);
const transferError = ref("");
const transferSubmitting = ref(false);

const confirmAction = ref<"withdraw" | "cancel" | null>(null);
const confirmReason = ref("");
const confirmError = ref("");
const confirmSubmitting = ref(false);

const urgeSubmitting = ref(false);

const ccEntries = ref<CcEntry[]>([]);
const adminBusy = ref(false);
const migrateVersion = ref("");
const migrateError = ref("");

const attachments = ref<AttachmentItem[]>([]);
const attachmentsLoading = ref(false);
const attachmentError = ref("");
const attachmentUploading = ref(false);
const attachmentDeleting = ref<string | null>(null);
const attachmentDownloading = ref<string | null>(null);
const attachmentInput = ref<HTMLInputElement | null>(null);

const maxAttachmentBytes = 20 * 1024 * 1024;

const commentText = ref("");
const commentError = ref("");
const commentSubmitting = ref(false);

let transferSearchTimer: number | undefined;

let controller: AbortController | null = null;

const pendingTask = computed(() => {
  const subject = session.identity?.subject;
  return (
    detail.value?.tasks.find(
      (task) =>
        task.status === "pending" && (!subject || task.assignee?.id === subject),
    ) ?? null
  );
});

/** 认领池中命中本人身份（角色/部门）的未认领任务。 */
const claimableTask = computed(() => {
  const identity = session.identity;
  if (!identity) return null;
  const groups = new Set<string>(identity.roles.map((role) => `role:${role.code}`));
  for (const unit of identity.orgUnits ?? []) groups.add(`orgUnit:${unit.id}`);
  return (
    detail.value?.tasks.find(
      (task) =>
        task.status === "pending" &&
        task.assignee == null &&
        task.candidateGroup != null &&
        groups.has(task.candidateGroup),
    ) ?? null
  );
});

const currentConfig = computed(() => {
  const nodeId = detail.value?.currentNodeId;
  if (!nodeId) return undefined;
  return definitionVersion.value?.definition.nodes.find((node) => node.id === nodeId)?.config;
});

const rejectTargets = computed(() => {
  const targets = currentConfig.value?.rejectTargets ?? [];
  return targets.map((nodeId) => ({
    value: nodeId,
    label:
      definitionVersion.value?.definition.nodes.find((node) => node.id === nodeId)?.name ??
      nodeId,
  }));
});

const opinionRequired = computed(() => currentConfig.value?.opinionRequired === true);

const canApprove = computed(
  () =>
    Boolean(pendingTask.value) &&
    detail.value?.allowedActions.includes("approve") === true &&
    formResponse.value !== null,
);

const canReject = computed(
  () =>
    Boolean(pendingTask.value) &&
    detail.value?.allowedActions.includes("reject") === true,
);

const isRunning = computed(() => detail.value?.status === "running");
const showActionBar = computed(
  () => (Boolean(pendingTask.value) || Boolean(claimableTask.value)) && isRunning.value,
);

const isInitiator = computed(
  () => Boolean(detail.value) && detail.value?.applicant.id === session.identity?.subject,
);
const isAdmin = computed(
  () =>
    session.identity?.roles.some((role) => ["tenant_admin", "admin"].includes(role.code)) ??
    false,
);

const canTransfer = computed(() => pendingTask.value?.allowedActions.includes("transfer") === true);
const canAddSignatory = computed(
  () =>
    pendingTask.value?.allowedActions.includes("add-signatory") === true ||
    (pendingTask.value !== null && pendingTask.value.mode !== "any" && isRunning.value),
);
const canRemoveSignatory = computed(
  () =>
    pendingTask.value !== null &&
    isRunning.value &&
    (pendingTask.value.allowedActions.includes("remove-signatory") === true ||
      removeCandidates.value.length > 0),
);
const canWithdrawApproval = computed(
  () => isRunning.value && myApprovedTask.value !== null && !pendingTask.value,
);
const canUrge = computed(() => isRunning.value && Boolean(detail.value));
const canWithdraw = computed(
  () =>
    isRunning.value &&
    isInitiator.value &&
    detail.value?.allowedActions.includes("withdraw") === true,
);
const canCancel = computed(
  () =>
    isRunning.value &&
    isAdmin.value &&
    detail.value?.allowedActions.includes("cancel") === true,
);
const isSuspended = computed(() => detail.value?.status === "suspended");
const canSuspend = computed(
  () => isRunning.value && detail.value?.allowedActions.includes("suspend") === true,
);
const canResume = computed(
  () => isSuspended.value && detail.value?.allowedActions.includes("resume") === true,
);
const canMigrate = computed(
  () =>
    (isRunning.value || isSuspended.value) &&
    detail.value?.allowedActions.includes("migrate") === true,
);
const showSideActions = computed(
  () =>
    !showActionBar.value &&
    (canUrge.value || canWithdraw.value || canCancel.value || canSuspend.value || canResume.value || canMigrate.value),
);

const editableFields = computed(() => {
  if (!formResponse.value) return [];
  return Object.entries(formResponse.value.fields)
    .filter(([, permission]) => permission.visible && !permission.readonly)
    .map(([field]) => field);
});

const currentTaskMeta = computed(() => {
  if (!pendingTask.value) return "";
  if (pendingTask.value.dueAt) {
    return `发起人 ${detail.value?.applicant.name ?? "—"} · 到期 ${formatRelative(pendingTask.value.dueAt)}`;
  }
  return `发起人 ${detail.value?.applicant.name ?? "—"} · ${formatRelative(pendingTask.value.createdAt)}创建`;
});

const subtaskModeLabel = computed(() => {
  const mode = pendingTask.value?.mode;
  if (!mode) return "";
  if (mode === "all") return "会签";
  if (mode === "sequence") return "顺序审批";
  return "或签";
});

function timelineTone(type: TimelineEntry["type"]): string {
  switch (type) {
    case "approved":
    case "completed":
      return "green";
    case "rejected":
      return "red";
    case "task-created":
      return "blue";
    case "cc":
      return "violet";
    case "urge":
    case "timeout":
      return "amber";
    default:
      return "gray";
  }
}

function timelineIcon(type: TimelineEntry["type"]): string {
  switch (type) {
    case "approved":
    case "completed":
      return "check";
    case "rejected":
      return "close";
    case "task-created":
      return "clock";
    case "cc":
      return "cc";
    case "comment":
      return "file";
    case "urge":
      return "bell";
    case "started":
      return "send";
    default:
      return "spark";
  }
}

function timelineNote(entry: TimelineEntry): string {
  const detailValue = entry.detail ?? {};
  const note =
    detailValue.opinion ??
    detailValue.content ??
    detailValue.message ??
    detailValue.reason ??
    detailValue.title;
  return typeof note === "string" ? note : "";
}

function personIdsForForm(
  form: WorkflowForm,
  data: Record<string, unknown>,
): string[] {
  const ids = new Set<string>();
  for (const [key, schema] of Object.entries(form.jsonSchema.properties ?? {})) {
    if (schema["x-wf"]?.widget !== "person") continue;
    const value = data[key];
    const values = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
    for (const item of values) {
      if (item !== "" && item !== null && item !== undefined) ids.add(String(item));
    }
  }
  return [...ids];
}

async function preloadLookups(
  form: WorkflowForm,
  data: Record<string, unknown>,
): Promise<void> {
  const dictionaryCodes = new Set<string>();
  for (const schema of Object.values(form.jsonSchema.properties ?? {})) {
    const code = schema["x-wf"]?.dictCode;
    if (code) dictionaryCodes.add(code);
  }
  const ids = personIdsForForm(form, data);
  const tasks: Array<Promise<unknown>> = [];
  if (ids.length) tasks.push(getUsers(ids));
  for (const code of dictionaryCodes) tasks.push(getDictionaryItems(code));
  await Promise.allSettled(tasks);
}

async function load(): Promise<void> {
  controller?.abort();
  const abort = new AbortController();
  controller = abort;
  loading.value = true;
  loadError.value = "";
  actionError.value = "";
  opinion.value = "";
  rejectTarget.value = "";
  transferError.value = "";
  confirmError.value = "";

  try {
    const [instance, timelinePage, definitions, ccPage] = await Promise.all([
      api.getInstance(id.value, abort.signal),
      api.getTimeline(id.value, abort.signal),
      api.listDefinitions(abort.signal).catch(() => null),
      api.ccRecipients(id.value).catch(() => ({ items: [], nextCursor: null })),
    ]);
    if (abort.signal.aborted) return;

    detail.value = instance;
    timeline.value = timelinePage;
    ccEntries.value = ccPage.items;
    definitionName.value =
      definitions?.items.find((item) => item.key === instance.definitionKey)?.name ??
      definitionLabel(instance.definitionKey);

    const task = instance.tasks.find((item) => item.status === "pending");
    const [form, version] = await Promise.all([
      api.getInstanceForm(id.value, task?.id, abort.signal),
      api
        .getDefinitionVersion(instance.definitionKey, instance.definitionVersion, abort.signal)
        .catch(() => null),
    ]);
    if (abort.signal.aborted) return;

    // Preload labels before the first render so read-only fields never flash
    // raw dictionary codes or user ids. Failures still fall back gracefully.
    await preloadLookups(form.form, form.data);
    if (abort.signal.aborted) return;

    formResponse.value = form;
    originalData.value = JSON.parse(JSON.stringify(form.data)) as Record<string, unknown>;
    definitionVersion.value = version;
    document.title = `${instance.title} · Workflow Workbench`;
    void loadAttachments();
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    if (abort.signal.aborted) return;
    loadError.value =
      error instanceof ApiError
        ? error.message
        : error instanceof Error
          ? error.message
          : "无法加载审批详情。";
  } finally {
    if (controller === abort) loading.value = false;
  }
}

const canUploadAttachment = computed(
  () =>
    Boolean(detail.value) &&
    detail.value?.status === "running" &&
    Boolean(formResponse.value) &&
    session.identity !== null,
);

function canDeleteAttachment(item: AttachmentItem): boolean {
  if (!detail.value) return false;
  // The uploader may always remove their own file; otherwise the instance
  // must still be running, matching the server-side rule.
  return item.uploader?.id === session.identity?.subject || canUploadAttachment.value;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

async function loadAttachments(): Promise<void> {
  if (!id.value) return;
  attachmentsLoading.value = true;
  attachmentError.value = "";
  try {
    const page = await api.listAttachments(id.value, { limit: 100 });
    attachments.value = page.items;
  } catch (error) {
    if (handleUnauthorized(error)) return;
    // A missing permission or an old server should not break the detail page.
    attachmentError.value = messageOf(error, "附件列表加载失败。");
  } finally {
    attachmentsLoading.value = false;
  }
}

function pickAttachment(): void {
  attachmentInput.value?.click();
}

async function onAttachmentPicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file || !detail.value) return;
  attachmentError.value = "";
  if (file.size > maxAttachmentBytes) {
    attachmentError.value = `「${file.name}」超过 ${formatBytes(maxAttachmentBytes)} 上限。`;
    return;
  }
  attachmentUploading.value = true;
  try {
    const uploaded = await api.uploadAttachment(
      file,
      detail.value.id,
      "attachment",
    );
    attachments.value = [
      {
        ...uploaded,
        instanceId: detail.value.id,
        fieldId: "attachment",
        uploader: {
          id: session.identity?.subject ?? "",
          name: session.identity?.name ?? null,
        },
      },
      ...attachments.value,
    ];
    pushToast({ tone: "success", title: "附件已上传", message: `${file.name} 已存入附件存储。` });
    await loadAttachments();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    attachmentError.value = messageOf(error, "附件上传失败，请重试。");
  } finally {
    attachmentUploading.value = false;
  }
}

async function saveAttachment(item: AttachmentItem): Promise<void> {
  attachmentError.value = "";
  attachmentDownloading.value = item.id;
  try {
    await downloadAttachment(item.id, item.name);
  } catch (error) {
    if (handleUnauthorized(error)) return;
    attachmentError.value = messageOf(error, "附件下载失败，请重试。");
  } finally {
    attachmentDownloading.value = null;
  }
}

async function removeAttachment(item: AttachmentItem): Promise<void> {
  if (attachmentDeleting.value) return;
  attachmentError.value = "";
  attachmentDeleting.value = item.id;
  try {
    await api.deleteAttachment(item.id);
    attachments.value = attachments.value.filter((entry) => entry.id !== item.id);
    pushToast({ tone: "success", title: "附件已删除", message: `${item.name} 已从附件存储移除。` });
  } catch (error) {
    if (handleUnauthorized(error)) return;
    attachmentError.value = messageOf(error, "附件删除失败，请重试。");
  } finally {
    attachmentDeleting.value = null;
  }
}

function handleUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

async function approve(): Promise<void> {
  if (!detail.value || !pendingTask.value || submitting.value) return;
  actionError.value = "";
  const issues = formRef.value?.validate() ?? [];
  if (issues.length) {
    actionError.value = `请先修正表单：${issues[0]?.message ?? "存在校验错误"}`;
    return;
  }
  if (opinionRequired.value && !opinion.value.trim()) {
    actionError.value = "该节点必须填写审批意见。";
    return;
  }

  const submission = formRef.value?.getSubmission() ?? formResponse.value?.data ?? {};
  const patch = diffFormData(originalData.value, submission, editableFields.value);

  submitting.value = "approve";
  try {
    await api.approve(detail.value.id, {
      taskId: pendingTask.value.id,
      opinion: opinion.value.trim() || undefined,
      formData: Object.keys(patch).length ? patch : undefined,
    });
    pushToast({
      tone: "success",
      title: "已同意",
      message: "审批结果已提交，流程状态已更新。",
    });
    await load();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    if (error instanceof ApiError && error.status === 409) {
      pushToast({ tone: "error", title: "任务状态已变化", message: error.message });
      await load();
      return;
    }
    actionError.value = error instanceof Error ? error.message : "提交失败，请重试。";
  } finally {
    submitting.value = null;
  }
}

async function reject(): Promise<void> {
  if (!detail.value || !pendingTask.value || submitting.value) return;
  actionError.value = "";
  if (!opinion.value.trim()) {
    actionError.value = "驳回时必须填写意见。";
    return;
  }

  submitting.value = "reject";
  try {
    await api.reject(detail.value.id, {
      taskId: pendingTask.value.id,
      opinion: opinion.value.trim(),
      targetNodeId: rejectTarget.value || undefined,
    });
    pushToast({
      tone: "info",
      title: "已驳回",
      message: rejectTarget.value ? "流程已退回指定节点。" : "流程已终止。",
    });
    await load();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    if (error instanceof ApiError && error.status === 409) {
      pushToast({ tone: "error", title: "任务状态已变化", message: error.message });
      await load();
      return;
    }
    actionError.value = error instanceof Error ? error.message : "提交失败，请重试。";
  } finally {
    submitting.value = null;
  }
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiError
    ? error.message
    : error instanceof Error
      ? error.message
      : fallback;
}

async function refreshTimeline(): Promise<void> {
  if (!detail.value) return;
  try {
    timeline.value = await api.getTimeline(detail.value.id);
  } catch {
    // Keep the current timeline; the next refresh will retry.
  }
}

function openTransfer(): void {
  transferOpen.value = true;
  transferQuery.value = "";
  transferTarget.value = null;
  transferOpinion.value = "";
  transferError.value = "";
  void runTransferSearch("");
}

function closeTransfer(): void {
  if (transferSubmitting.value) return;
  transferOpen.value = false;
}

async function runTransferSearch(query: string): Promise<void> {
  transferLoading.value = true;
  try {
    const users = await searchUsers(query, 20);
    transferMembers.value = users.filter((user) => user.id !== session.identity?.subject);
  } catch {
    transferMembers.value = [];
  } finally {
    transferLoading.value = false;
  }
}

function queueTransferSearch(): void {
  window.clearTimeout(transferSearchTimer);
  transferSearchTimer = window.setTimeout(() => {
    void runTransferSearch(transferQuery.value);
  }, 260);
}

async function submitTransfer(): Promise<void> {
  if (!detail.value || !pendingTask.value || !transferTarget.value || transferSubmitting.value) {
    return;
  }
  const target = transferTarget.value;
  transferSubmitting.value = true;
  transferError.value = "";
  try {
    await api.transfer(detail.value.id, {
      taskId: pendingTask.value.id,
      toUserId: target.id,
      opinion: transferOpinion.value.trim() || undefined,
    });
    pushToast({
      tone: "success",
      title: "已转交",
      message: `任务已转交给 ${target.name}，由其继续处理。`,
    });
    transferOpen.value = false;
    await load();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    if (error instanceof ApiError && error.status === 409) {
      pushToast({ tone: "error", title: "任务状态已变化", message: error.message });
      transferOpen.value = false;
      await load();
      return;
    }
    transferError.value = messageOf(error, "转交失败，请重试。");
  } finally {
    transferSubmitting.value = false;
  }
}

function openSign(mode: "add" | "remove"): void {
  signMode.value = mode;
  signSelected.value = [];
  signOpinion.value = "";
  signError.value = "";
  signOpen.value = true;
  void runSignSearch("");
}

function closeSign(): void {
  if (signSubmitting.value) return;
  signOpen.value = false;
}

async function runSignSearch(query: string): Promise<void> {
  transferLoading.value = true;
  try {
    const users = await searchUsers(query, 20);
    transferMembers.value = users.filter((user) => user.id !== session.identity?.subject);
  } catch {
    transferMembers.value = [];
  } finally {
    transferLoading.value = false;
  }
}

function toggleSign(user: DirectoryUser): void {
  const index = signSelected.value.findIndex((item) => item.id === user.id);
  if (index >= 0) signSelected.value.splice(index, 1);
  else signSelected.value = [...signSelected.value, user];
}

async function submitSign(): Promise<void> {
  if (!detail.value || !pendingTask.value || signSubmitting.value) return;
  if (signMode.value === "add" && signSelected.value.length === 0) {
    signError.value = "请选择要加签的人员。";
    return;
  }
  if (signMode.value === "remove" && signSelected.value.length === 0) {
    signError.value = "请选择要减签的人员。";
    return;
  }
  signSubmitting.value = true;
  signError.value = "";
  try {
    const userIds = signSelected.value.map((user) => user.id);
    if (signMode.value === "add") {
      await api.addSignatory(detail.value.id, {
        taskId: pendingTask.value!.id,
        userIds,
        opinion: signOpinion.value.trim() || undefined,
      });
      pushToast({
        tone: "success",
        title: "已加签",
        message: `已邀请 ${signSelected.value.map((user) => user.name).join("、")} 参与审批。`,
      });
    } else {
      // 契约 remove-signatory 是单 userId：多选时逐个调用（逐条幂等）。
      for (const user of signSelected.value) {
        await api.removeSignatory(detail.value.id, {
          taskId: pendingTask.value!.id,
          userId: user.id,
          opinion: signOpinion.value.trim() || undefined,
        });
      }
      pushToast({
        tone: "success",
        title: "已减签",
        message: `已移除 ${signSelected.value.map((user) => user.name).join("、")} 的待办。`,
      });
    }
    signOpen.value = false;
    await load();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    signError.value = messageOf(error, signMode.value === "add" ? "加签失败，请重试。" : "减签失败，请重试。");
  } finally {
    signSubmitting.value = false;
  }
}

async function submitWithdrawApproval(): Promise<void> {
  if (!detail.value || !myApprovedTask.value || signSubmitting.value) return;
  signSubmitting.value = true;
  try {
    await api.withdrawApproval(detail.value.id, { taskId: myApprovedTask.value.id });
    pushToast({
      tone: "success",
      title: "已撤回审批",
      message: "你提交的同意已撤回，任务回到待办。",
    });
    await load();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    pushToast({ tone: "error", title: "撤回失败", message: messageOf(error, "请稍后重试。") });
  } finally {
    signSubmitting.value = false;
  }
}

function openConfirm(action: "withdraw" | "cancel"): void {
  confirmAction.value = action;
  confirmReason.value = "";
  confirmError.value = "";
}

function closeConfirm(): void {
  if (confirmSubmitting.value) return;
  confirmAction.value = null;
}

async function submitConfirm(): Promise<void> {
  if (!detail.value || !confirmAction.value || confirmSubmitting.value) return;
  const action = confirmAction.value;
  const reason = confirmReason.value.trim();
  if (!reason) {
    confirmError.value = action === "withdraw" ? "请填写撤销原因。" : "请填写取消原因。";
    return;
  }

  confirmSubmitting.value = true;
  confirmError.value = "";
  try {
    if (action === "withdraw") await api.withdraw(detail.value.id, reason);
    else await api.cancel(detail.value.id, reason);
    pushToast({
      tone: "success",
      title: action === "withdraw" ? "已撤销" : "已取消",
      message: "流程已结束，当前待办已同步取消。",
    });
    confirmAction.value = null;
    await load();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    if (error instanceof ApiError && error.status === 409) {
      pushToast({ tone: "error", title: "流程状态已变化", message: error.message });
      confirmAction.value = null;
      await load();
      return;
    }
    confirmError.value = messageOf(error, "操作失败，请重试。");
  } finally {
    confirmSubmitting.value = false;
  }
}

async function urge(): Promise<void> {
  if (!detail.value || urgeSubmitting.value) return;
  urgeSubmitting.value = true;
  try {
    await api.urge(detail.value.id);
    pushToast({
      tone: "info",
      title: "已催办",
      message: "当前审批人会收到提醒，5 分钟内不能重复催办。",
    });
    await refreshTimeline();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    pushToast({
      tone: "error",
      title: "催办失败",
      message: messageOf(error, "请稍后重试。"),
    });
  } finally {
    urgeSubmitting.value = false;
  }
}

async function claim(): Promise<void> {
  if (!claimableTask.value || adminBusy.value) return;
  adminBusy.value = true;
  try {
    await api.claimTask(claimableTask.value.id);
    pushToast({
      tone: "success",
      title: "已认领",
      message: "任务已分配给你，可以继续处理。",
    });
    await load();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    pushToast({
      tone: "error",
      title: "认领失败",
      message: messageOf(error, "任务可能已被他人认领。"),
    });
    await load();
  } finally {
    adminBusy.value = false;
  }
}

async function toggleSuspend(): Promise<void> {
  if (!detail.value || adminBusy.value) return;
  const suspending = isRunning.value;
  if (suspending && !window.confirm("挂起后实例冻结定时器并阻断审批动作，确认挂起？")) return;
  adminBusy.value = true;
  try {
    if (suspending) await api.suspendInstance(detail.value.id);
    else await api.resumeInstance(detail.value.id);
    pushToast({
      tone: "success",
      title: suspending ? "已挂起" : "已恢复",
      message: suspending ? "实例已冻结，恢复前无法继续审批。" : "实例已恢复运行，待办继续推进。",
    });
    await load();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    pushToast({
      tone: "error",
      title: suspending ? "挂起失败" : "恢复失败",
      message: messageOf(error, "请稍后重试。"),
    });
  } finally {
    adminBusy.value = false;
  }
}

async function migrate(): Promise<void> {
  if (!detail.value || adminBusy.value) return;
  const target = migrateVersion.value.trim();
  if (!target) {
    migrateError.value = "请填写目标定义版本号（x.y.z）。";
    return;
  }
  adminBusy.value = true;
  migrateError.value = "";
  try {
    const result = await api.migrateInstance(detail.value.id, target);
    pushToast({
      tone: "success",
      title: "已迁移",
      message: `实例已迁移到 ${result.definitionVersion}，待办按新版本节点继续。`,
    });
    migrateVersion.value = "";
    await load();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    migrateError.value = messageOf(error, "迁移失败，请确认目标版本存在且节点兼容。");
  } finally {
    adminBusy.value = false;
  }
}

async function sendComment(): Promise<void> {
  if (!detail.value || commentSubmitting.value) return;
  const content = commentText.value.trim();
  if (!content) return;
  commentSubmitting.value = true;
  commentError.value = "";
  try {
    await api.comment(detail.value.id, content);
    commentText.value = "";
    await refreshTimeline();
    pushToast({ tone: "success", title: "已发表评论", message: "评论已写入流转记录。" });
  } catch (error) {
    if (handleUnauthorized(error)) return;
    commentError.value = messageOf(error, "评论发送失败，请重试。");
  } finally {
    commentSubmitting.value = false;
  }
}

watch(
  id,
  () => {
    transferOpen.value = false;
    confirmAction.value = null;
    commentText.value = "";
    commentError.value = "";
    attachments.value = [];
    attachmentError.value = "";
    void load();
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  controller?.abort();
  window.clearTimeout(transferSearchTimer);
});

function goBack(): void {
  void router.push("/workbench/todo");
}
</script>

<template>
  <div class="detail" :class="{ 'detail--has-action': showActionBar }">
    <div class="detail__breadcrumb">
      <button type="button" class="back-link" @click="goBack">
        <AppIcon name="arrow-left" :size="15" />
        工作台
      </button>
      <span class="detail__crumb-sep">/</span>
      <span class="detail__crumb-current">{{ definitionName || "审批详情" }}</span>
    </div>

    <div v-if="loading" class="detail-skeleton" aria-label="正在加载审批详情">
      <div class="skeleton detail-skeleton__header"></div>
      <div class="detail-skeleton__grid">
        <div class="skeleton detail-skeleton__block"></div>
        <div class="skeleton detail-skeleton__side"></div>
      </div>
    </div>

    <div v-else-if="loadError" class="detail-error">
      <ErrorState title="无法打开审批详情" :message="loadError" @retry="load" />
      <button type="button" class="btn btn--sm" @click="goBack">返回工作台</button>
    </div>

    <template v-else-if="detail">
      <header class="instance-header card">
        <div class="instance-header__top">
          <div class="instance-header__title-wrap">
            <div class="instance-header__title-line">
              <h2>{{ detail.title }}</h2>
              <StatusPill :status="detail.status" />
            </div>
            <p class="instance-header__subtitle">
              {{ definitionName }}
              <span class="instance-header__dot">·</span>
              v{{ detail.definitionVersion }}
              <template v-if="detail.businessKey">
                <span class="instance-header__dot">·</span>
                <span class="mono">{{ detail.businessKey }}</span>
              </template>
            </p>
          </div>
          <span v-if="showActionBar" class="instance-header__flag">待你审批</span>
        </div>

        <dl class="meta-grid">
          <div class="meta">
            <dt>发起人</dt>
            <dd class="meta__person">
              <UserAvatar :name="detail.applicant.name" :size="24" />
              {{ detail.applicant.name }}
            </dd>
          </div>
          <div class="meta">
            <dt>当前节点</dt>
            <dd>
              <span v-if="isRunning && detail.currentNodeName" class="meta__node">
                <span class="meta__node-dot meta__node-dot--live"></span>
                {{ detail.currentNodeName }}
              </span>
              <span v-else class="muted">流程已结束</span>
            </dd>
          </div>
          <div class="meta">
            <dt>发起时间</dt>
            <dd>{{ formatDateTime(detail.startedAt) }}</dd>
          </div>
          <div class="meta">
            <dt>最后更新</dt>
            <dd>{{ formatDateTime(detail.updatedAt) }}</dd>
          </div>
          <div class="meta">
            <dt>表单版本</dt>
            <dd class="mono">{{ detail.formKey }}@{{ detail.formVersion }}</dd>
          </div>
        </dl>
      </header>

      <div class="detail__grid">
        <div class="detail__main">
          <section class="form-card card">
            <header class="card-header">
              <div>
                <h3>申请信息</h3>
                <p>{{ formResponse?.form.name ?? "运行时表单" }} · v{{ formResponse?.form.version ?? detail.formVersion }}</p>
              </div>
              <span class="card-header__hint">
                <AppIcon name="lock" :size="13" />
                只读字段由服务端裁剪
              </span>
            </header>
            <div v-if="formResponse" class="form-card__body">
              <FormRenderer
                ref="formRef"
                :form="formResponse.form"
                :model-value="formResponse.data"
                :field-access="formResponse.fields"
                :lookups="lookups"
              />
            </div>
          </section>
        </div>

        <aside class="detail__aside">
          <section
            v-if="showActionBar && !pendingTask && claimableTask"
            class="action-card card"
            aria-label="认领任务"
          >
            <header class="action-card__header">
              <div>
                <span class="action-card__eyebrow">CLAIM POOL</span>
                <h3>{{ claimableTask.nodeName }}</h3>
              </div>
              <span class="action-card__badge">待认领</span>
            </header>
            <p class="action-card__meta">
              该任务由「{{ claimableTask.candidateGroup }}」候选池处理，认领后即可审批。
            </p>
            <button
              type="button"
              class="btn btn--primary btn--lg"
              :disabled="adminBusy"
              data-testid="task-claim"
              @click="claim"
            >
              {{ adminBusy ? "认领中…" : "认领任务" }}
            </button>
          </section>
          <section
            v-if="showActionBar && pendingTask"
            class="action-card card"
            aria-label="审批操作"
          >
            <header class="action-card__header">
              <div>
                <span class="action-card__eyebrow">APPROVAL</span>
                <h3>{{ pendingTask.nodeName }}</h3>
              </div>
              <span class="action-card__badge">{{ subtaskModeLabel }}</span>
            </header>
            <p class="action-card__meta">{{ currentTaskMeta }}</p>

            <label class="action-card__label" for="approval-opinion">
              审批意见
              <em v-if="opinionRequired">必填</em>
              <span v-else>选填</span>
            </label>
            <textarea
              id="approval-opinion"
              v-model="opinion"
              class="action-card__textarea"
              rows="3"
              maxlength="2000"
              :placeholder="opinionRequired ? '请填写审批意见' : '可补充说明，将写入流转记录'"
            />
            <span class="action-card__counter">{{ opinion.length }}/2000</span>

            <template v-if="rejectTargets.length">
              <label class="action-card__label" for="reject-target">驳回后返回</label>
              <select id="reject-target" v-model="rejectTarget" class="action-card__select">
                <option value="">终止流程</option>
                <option v-for="target in rejectTargets" :key="target.value" :value="target.value">
                  {{ target.label }}
                </option>
              </select>
            </template>

            <p v-if="actionError" class="action-card__error" role="alert">{{ actionError }}</p>

            <div class="action-card__buttons">
              <button
                type="button"
                class="btn btn--danger"
                :disabled="!canReject || submitting !== null"
                @click="reject"
              >
                {{ submitting === "reject" ? "提交中…" : "驳回" }}
              </button>
              <button
                type="button"
                class="btn btn--primary"
                :disabled="!canApprove || submitting !== null"
                @click="approve"
              >
                {{ submitting === "approve" ? "提交中…" : "同意" }}
              </button>
            </div>
            <button
              v-if="canTransfer"
              type="button"
              class="action-card__transfer"
              @click="openTransfer"
            >
              <AppIcon name="send" :size="12" />
              转交给其他人
            </button>
            <button
              v-if="canAddSignatory"
              type="button"
              class="action-card__transfer"
              @click="openSign('add')"
            >
              <AppIcon name="cc" :size="12" />
              加签
            </button>
            <button
              v-if="canRemoveSignatory && removeCandidates.length"
              type="button"
              class="action-card__transfer"
              @click="openSign('remove')"
            >
              <AppIcon name="close" :size="12" />
              减签
            </button>
            <button
              v-if="myApprovedTask"
              type="button"
              class="action-card__transfer"
              :disabled="signSubmitting"
              @click="submitWithdrawApproval"
            >
              <AppIcon name="clock" :size="12" />
              {{ signSubmitting ? "撤回中…" : "撤回我的同意" }}
            </button>
            <p class="action-card__footnote">
              <AppIcon name="lock" :size="11" />
              服务端会重新校验任务归属与字段权限
            </p>
          </section>

          <section v-else class="settled-card card">
            <span class="settled-card__icon" :class="`settled-card__icon--${detail.status}`">
              <AppIcon :name="detail.status === 'completed' ? 'check' : 'clock'" :size="18" />
            </span>
            <div>
              <h3>{{ isRunning ? "当前没有待你处理的任务" : "流程已结束" }}</h3>
              <p>
                {{
                  isRunning
                    ? "任务可能已流转至其他审批人，或你只有查看权限。"
                    : "此实例已归档，仅保留查看与流转记录。"
                }}
              </p>
            </div>
          </section>

          <section v-if="showSideActions" class="ops-card card" aria-label="流程操作">
            <header class="ops-card__head">
              <h3>流程操作</h3>
              <span>由服务端授权</span>
            </header>
            <div class="ops-card__buttons">
              <button
                v-if="canUrge"
                type="button"
                class="btn btn--sm"
                :disabled="urgeSubmitting"
                @click="urge"
              >
                <AppIcon name="bell" :size="13" />
                {{ urgeSubmitting ? "催办中…" : "催办" }}
              </button>
              <button
                v-if="canWithdraw"
                type="button"
                class="btn btn--sm btn--danger"
                @click="openConfirm('withdraw')"
              >
                撤销流程
              </button>
              <button
                v-if="canCancel"
                type="button"
                class="btn btn--sm"
                @click="openConfirm('cancel')"
              >
                取消流程
              </button>
              <button
                v-if="canSuspend || canResume"
                type="button"
                class="btn btn--sm"
                :disabled="adminBusy"
                data-testid="instance-suspend-toggle"
                @click="toggleSuspend"
              >
                {{ adminBusy ? "处理中…" : canSuspend ? "挂起实例" : "恢复实例" }}
              </button>
            </div>
            <p v-if="canWithdraw || canCancel" class="ops-card__hint">
              撤销或取消会结束流程并同步取消所有待办，操作会写入流转记录。
            </p>
            <p v-if="canSuspend" class="ops-card__hint">
              挂起会冻结定时器并阻断审批动作，恢复后继续推进；仅持有 instance.suspend 权限的管理员可见。
            </p>
            <div v-if="canMigrate" class="ops-card__migrate">
              <label class="ops-card__migrate-label" for="migrate-version">迁移到版本</label>
              <div class="ops-card__migrate-row">
                <input
                  id="migrate-version"
                  v-model="migrateVersion"
                  class="input input--compact"
                  placeholder="1.0.1"
                  :disabled="adminBusy"
                />
                <button
                  type="button"
                  class="btn btn--sm"
                  :disabled="adminBusy || !migrateVersion.trim()"
                  data-testid="instance-migrate"
                  @click="migrate"
                >
                  迁移
                </button>
              </div>
              <span v-if="migrateError" class="ops-card__error">{{ migrateError }}</span>
              <span v-else class="ops-card__hint">运行中/挂起实例可迁移到新版本，待办按节点兼容性校验。</span>
            </div>
          </section>

          <section v-if="ccEntries.length" class="attachment-card card" aria-label="抄送列表">
            <header class="card-header card-header--compact">
              <div>
                <h3>抄送</h3>
                <p>{{ ccEntries.length }} 人 · 抄送自流程节点</p>
              </div>
            </header>
            <ul class="cc-list">
              <li v-for="entry in ccEntries" :key="entry.id" class="cc-list__item">
                <UserAvatar :name="entry.user.name" :src="entry.user.avatarUrl ?? null" :size="22" />
                <span class="cc-list__name">{{ entry.user.name }}</span>
                <span class="cc-list__meta">
                  {{ entry.readAt ? "已读" : "未读" }} · {{ formatRelative(entry.addedAt) }}
                </span>
              </li>
            </ul>
          </section>

          <section class="attachment-card card" aria-label="附件">
            <header class="card-header card-header--compact">
              <div>
                <h3>附件</h3>
                <p>
                  {{ attachments.length }} 个文件 · 下载需实例可见性
                </p>
              </div>
              <button
                v-if="canUploadAttachment"
                type="button"
                class="btn btn--sm"
                :disabled="attachmentUploading"
                @click="pickAttachment"
              >
                <AppIcon name="paperclip" :size="13" />
                {{ attachmentUploading ? "上传中…" : "上传" }}
              </button>
            </header>
            <input
              ref="attachmentInput"
              type="file"
              class="attachment-card__input"
              @change="onAttachmentPicked"
            />
            <div class="attachment-card__body">
              <p v-if="attachmentsLoading" class="attachment-card__hint">正在读取附件…</p>
              <p v-else-if="!attachments.length" class="attachment-card__hint">
                {{ canUploadAttachment ? "暂无附件，可上传审批材料。" : "该流程没有附件。" }}
              </p>
              <ul v-else class="attachment-list">
                <li v-for="item in attachments" :key="item.id" class="attachment-list__item">
                  <span class="attachment-list__icon"><AppIcon name="file" :size="15" /></span>
                  <div class="attachment-list__meta">
                    <button
                      type="button"
                      class="attachment-list__name"
                      :disabled="attachmentDownloading === item.id"
                      @click="saveAttachment(item)"
                    >
                      {{ item.name }}
                    </button>
                    <span class="attachment-list__sub">
                      {{ formatBytes(item.size) }} · {{ formatRelative(item.createdAt) }}
                      <template v-if="item.uploader?.name"> · {{ item.uploader.name }}</template>
                    </span>
                  </div>
                  <button
                    v-if="canDeleteAttachment(item)"
                    type="button"
                    class="attachment-list__remove"
                    :disabled="attachmentDeleting === item.id"
                    :aria-label="`删除 ${item.name}`"
                    @click="removeAttachment(item)"
                  >
                    <AppIcon name="close" :size="13" />
                  </button>
                </li>
              </ul>
              <p v-if="attachmentError" class="attachment-card__error" role="alert">
                {{ attachmentError }}
              </p>
            </div>
          </section>

          <section class="timeline-card card">
            <header class="card-header card-header--compact">
              <div>
                <h3>流转记录</h3>
                <p>{{ timeline?.items.length ?? 0 }} 条记录</p>
              </div>
            </header>

            <div v-if="timeline?.items.length" class="timeline">
              <ol class="timeline__list">
                <li
                  v-for="entry in timeline.items"
                  :key="entry.id"
                  class="timeline__item"
                  :class="`timeline__item--${timelineTone(entry.type)}`"
                >
                  <span class="timeline__dot">
                    <AppIcon :name="timelineIcon(entry.type)" :size="11" />
                  </span>
                  <div class="timeline__content">
                    <div class="timeline__top">
                      <span class="timeline__type">{{ timelineLabel(entry.type) }}</span>
                      <time>{{ formatDateTime(entry.at) }}</time>
                    </div>
                    <p class="timeline__summary">{{ entry.summary }}</p>
                    <p v-if="entry.actor" class="timeline__actor">{{ entry.actor.name }}</p>
                    <blockquote v-if="timelineNote(entry)" class="timeline__note">
                      {{ timelineNote(entry) }}
                    </blockquote>
                  </div>
                </li>
              </ol>
              <div v-if="showActionBar && pendingTask" class="timeline__pending">
                <span class="timeline__pending-dot"></span>
                <div>
                  <p>等待你处理 · {{ pendingTask.nodeName }}</p>
                  <span>{{ pendingTask.dueAt ? `到期 ${formatDateTime(pendingTask.dueAt)}` : "未设置截止时间" }}</span>
                </div>
              </div>
            </div>
            <p v-else class="timeline__empty">暂无流转记录</p>
          </section>

          <section v-if="detail" class="comment-card card" aria-label="讨论">
            <header class="card-header card-header--compact">
              <div>
                <h3>讨论</h3>
                <p>评论会同步写入流转记录</p>
              </div>
            </header>
            <div class="comment-card__body">
              <textarea
                v-model="commentText"
                class="comment-card__input"
                rows="3"
                maxlength="5000"
                placeholder="补充说明、同步背景信息…"
                aria-label="评论内容"
              />
              <div class="comment-card__foot">
                <span>{{ commentText.length }}/5000</span>
                <button
                  type="button"
                  class="btn btn--primary btn--sm"
                  :disabled="commentSubmitting || !commentText.trim()"
                  @click="sendComment"
                >
                  {{ commentSubmitting ? "发送中…" : "发送评论" }}
                </button>
              </div>
              <p v-if="commentError" class="comment-card__error" role="alert">{{ commentError }}</p>
            </div>
          </section>
        </aside>
      </div>
    </template>

    <Teleport to="body">
      <div v-if="transferOpen" class="modal" @click.self="closeTransfer">
        <section
          class="modal__panel"
          role="dialog"
          aria-modal="true"
          aria-labelledby="transfer-title"
        >
          <header class="modal__head">
            <div>
              <p class="modal__eyebrow">TRANSFER</p>
              <h2 id="transfer-title">转交任务</h2>
            </div>
            <button type="button" class="icon-btn" aria-label="关闭" @click="closeTransfer">
              <AppIcon name="close" :size="16" />
            </button>
          </header>
          <p class="modal__lead">
            选择一位同事继续处理「{{ pendingTask?.nodeName }}」，原任务会标记为已转交。
          </p>

          <label class="modal__label" for="transfer-search">接收人</label>
          <input
            id="transfer-search"
            v-model="transferQuery"
            class="modal__input"
            type="search"
            placeholder="搜索姓名或邮箱"
            autocomplete="off"
            @input="queueTransferSearch"
          />

          <div class="modal__people">
            <p v-if="transferLoading" class="modal__empty">正在加载成员…</p>
            <p v-else-if="!transferMembers.length" class="modal__empty">没有匹配的成员</p>
            <template v-else>
              <button
                v-for="member in transferMembers"
                :key="member.id"
                type="button"
                class="person-row"
                :class="{ 'person-row--active': transferTarget?.id === member.id }"
                @click="transferTarget = member"
              >
                <UserAvatar :name="member.name" :size="26" />
                <span class="person-row__body">
                  <strong>{{ member.name }}</strong>
                  <small>{{ member.email || member.username || member.id }}</small>
                </span>
                <AppIcon
                  v-if="transferTarget?.id === member.id"
                  name="check"
                  :size="14"
                />
              </button>
            </template>
          </div>

          <label class="modal__label" for="transfer-opinion">说明 <span>选填</span></label>
          <textarea
            id="transfer-opinion"
            v-model="transferOpinion"
            class="modal__textarea"
            rows="2"
            maxlength="2000"
            placeholder="补充转交原因"
          />

          <p v-if="transferError" class="modal__error" role="alert">{{ transferError }}</p>

          <div class="modal__actions">
            <button type="button" class="btn" :disabled="transferSubmitting" @click="closeTransfer">
              取消
            </button>
            <button
              type="button"
              class="btn btn--primary"
              :disabled="!transferTarget || transferSubmitting"
              @click="submitTransfer"
            >
              {{ transferSubmitting ? "转交中…" : "确认转交" }}
            </button>
          </div>
        </section>
      </div>

      <div v-if="signOpen" class="modal" @click.self="closeSign">
        <section class="modal__panel" role="dialog" aria-modal="true" aria-label="加签 / 减签">
          <header class="modal__head">
            <h3>{{ signMode === "add" ? "加签" : "减签" }}</h3>
            <button type="button" class="modal__close" @click="closeSign">×</button>
          </header>
          <label class="modal__label" for="sign-search">
            {{ signMode === "add" ? "搜索并选择要加签的人员" : "选择要减签的人员" }}
          </label>
          <div v-if="signMode === 'add'" class="modal__search">
            <input
              id="sign-search"
              v-model="transferQuery"
              class="modal__input"
              placeholder="姓名 / 用户名"
              @input="queueTransferSearch"
            />
          </div>
          <div class="modal__list" role="listbox" aria-multiselectable="true">
            <p v-if="signMode === 'add' && transferLoading" class="modal__empty">正在加载成员…</p>
            <template v-else-if="signMode === 'add'">
              <p v-if="!transferMembers.length" class="modal__empty">没有匹配的成员</p>
              <button
                v-for="user in transferMembers"
                :key="user.id"
                type="button"
                class="modal__option"
                :class="{ 'modal__option--active': signSelected.some((item) => item.id === user.id) }"
                role="option"
                :aria-selected="signSelected.some((item) => item.id === user.id)"
                @click="toggleSign(user)"
              >
                <span class="modal__avatar">{{ user.name.slice(0, 1) }}</span>
                <span>{{ user.name }}</span>
              </button>
            </template>
            <template v-else>
              <p v-if="!removeCandidates.length" class="modal__empty">当前节点没有其他待办人</p>
              <button
                v-for="user in removeCandidates"
                :key="user.id"
                type="button"
                class="modal__option"
                :class="{ 'modal__option--active': signSelected.some((item) => item.id === user.id) }"
                role="option"
                :aria-selected="signSelected.some((item) => item.id === user.id)"
                @click="toggleSign(user)"
              >
                <span class="modal__avatar">{{ user.name.slice(0, 1) }}</span>
                <span>{{ user.name }}</span>
              </button>
            </template>
          </div>
          <label class="modal__label" for="sign-opinion">说明 <span>选填</span></label>
          <input
            id="sign-opinion"
            v-model="signOpinion"
            class="modal__input"
            :placeholder="signMode === 'add' ? '补充加签说明' : '补充减签说明'"
          />
          <p v-if="signError" class="modal__error" role="alert">{{ signError }}</p>
          <footer class="modal__foot">
            <button type="button" class="btn btn--sm" @click="closeSign">取消</button>
            <button
              type="button"
              class="btn btn--primary btn--sm"
              :disabled="signSubmitting"
              @click="submitSign"
            >
              {{ signSubmitting ? "提交中…" : signMode === "add" ? "确认加签" : "确认减签" }}
            </button>
          </footer>
        </section>
      </div>

      <div v-if="confirmAction" class="modal" @click.self="closeConfirm">
        <section
          class="modal__panel modal__panel--compact"
          role="dialog"
          aria-modal="true"
          aria-labelledby="confirm-title"
        >
          <header class="modal__head">
            <div>
              <p class="modal__eyebrow">
                {{ confirmAction === "withdraw" ? "WITHDRAW" : "CANCEL" }}
              </p>
              <h2 id="confirm-title">
                {{ confirmAction === "withdraw" ? "撤销流程" : "取消流程" }}
              </h2>
            </div>
            <button type="button" class="icon-btn" aria-label="关闭" @click="closeConfirm">
              <AppIcon name="close" :size="16" />
            </button>
          </header>
          <p class="modal__lead">
            {{
              confirmAction === "withdraw"
                ? "撤销后流程立即结束，所有待办会被取消。该操作会写入流转记录，且不可恢复。"
                : "取消后流程立即结束，所有待办会被取消。该操作会写入流转记录，且不可恢复。"
            }}
          </p>

          <label class="modal__label" for="confirm-reason">
            原因 <em>必填</em>
          </label>
          <textarea
            id="confirm-reason"
            v-model="confirmReason"
            class="modal__textarea"
            rows="3"
            maxlength="2000"
            :placeholder="confirmAction === 'withdraw' ? '说明撤销原因' : '说明取消原因'"
          />

          <p v-if="confirmError" class="modal__error" role="alert">{{ confirmError }}</p>

          <div class="modal__actions">
            <button type="button" class="btn" :disabled="confirmSubmitting" @click="closeConfirm">
              返回
            </button>
            <button
              type="button"
              class="btn btn--danger"
              :disabled="confirmSubmitting || !confirmReason.trim()"
              @click="submitConfirm"
            >
              {{ confirmSubmitting ? "提交中…" : "确认" }}
            </button>
          </div>
        </section>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.detail {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.detail__breadcrumb {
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

.detail__crumb-sep {
  opacity: 0.45;
}

.detail__crumb-current {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.detail-skeleton {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.detail-skeleton__header {
  height: 168px;
  border-radius: var(--wf-radius-lg);
}

.detail-skeleton__grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 340px;
  gap: 16px;
}

.detail-skeleton__block {
  height: 520px;
  border-radius: var(--wf-radius-lg);
}

.detail-skeleton__side {
  height: 400px;
  border-radius: var(--wf-radius-lg);
}

.detail-error {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 12px;
}

.instance-header {
  padding: 20px 22px 18px;
}

.instance-header__top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.instance-header__title-wrap {
  min-width: 0;
}

.instance-header__title-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}

.instance-header__title-line h2 {
  color: var(--wf-text);
  font-size: 21px;
  font-weight: 650;
  letter-spacing: -0.03em;
  line-height: 1.3;
}

.instance-header__subtitle {
  margin-top: 5px;
  color: var(--wf-text-3);
  font-size: 11.5px;
}

.instance-header__dot {
  margin: 0 3px;
  opacity: 0.5;
}

.instance-header__flag {
  flex: none;
  padding: 4px 9px;
  border: 1px solid rgba(51, 92, 255, 0.18);
  border-radius: 6px;
  background: var(--wf-accent-soft);
  color: var(--wf-accent-strong);
  font-size: 10.5px;
  font-weight: 600;
}

.meta-grid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 18px;
  margin: 18px 0 0;
  padding-top: 15px;
  border-top: 1px solid var(--wf-border);
}

.meta {
  min-width: 0;
}

.meta dt {
  margin-bottom: 3px;
  color: var(--wf-text-3);
  font-size: 9.5px;
  font-weight: 550;
  letter-spacing: 0.04em;
}

.meta dd {
  display: flex;
  align-items: center;
  gap: 5px;
  overflow: hidden;
  margin: 0;
  color: var(--wf-text-2);
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.meta__person {
  gap: 6px !important;
}

.meta__node {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.meta__node-dot {
  width: 5px;
  height: 5px;
  flex: none;
  border-radius: 50%;
  background: var(--wf-text-3);
}

.meta__node-dot--live {
  background: var(--wf-accent);
  box-shadow: 0 0 0 3px var(--wf-accent-soft);
}

.detail__grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 340px;
  align-items: start;
  gap: 16px;
}

.detail__main {
  min-width: 0;
}

.detail__aside {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 16px;
  position: sticky;
  top: calc(var(--wf-header-height) + 14px);
}

.form-card {
  overflow: hidden;
}

.card-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 15px 20px 13px;
  border-bottom: 1px solid var(--wf-border);
}

.card-header h3 {
  color: var(--wf-text);
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.005em;
}

.card-header p {
  margin-top: 2px;
  color: var(--wf-text-3);
  font-size: 10.5px;
}

.card-header__hint {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding-top: 2px;
  color: var(--wf-text-3);
  font-size: 10px;
}

.form-card__body {
  padding: 20px 20px 10px;
}

.action-card {
  padding: 16px;
  border-color: rgba(51, 92, 255, 0.22);
  box-shadow: 0 2px 4px rgba(23, 32, 51, 0.03), 0 16px 38px rgba(23, 32, 51, 0.06);
}

.action-card__header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.action-card__eyebrow {
  color: var(--wf-accent);
  font-family: var(--wf-mono);
  font-size: 8.5px;
  font-weight: 600;
  letter-spacing: 0.14em;
}

.action-card__header h3 {
  margin-top: 2px;
  color: var(--wf-text);
  font-size: 15px;
  font-weight: 650;
  letter-spacing: -0.02em;
}

.action-card__badge {
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--wf-surface-2);
  color: var(--wf-text-3);
  font-size: 9.5px;
  white-space: nowrap;
}

.action-card__meta {
  margin-top: 3px;
  color: var(--wf-text-3);
  font-size: 10.5px;
}

.action-card__label {
  display: flex;
  align-items: baseline;
  gap: 5px;
  margin-top: 13px;
  margin-bottom: 5px;
  color: var(--wf-text-2);
  font-size: 10.5px;
  font-weight: 550;
}

.action-card__label em {
  color: var(--wf-danger);
  font-size: 9.5px;
  font-style: normal;
}

.action-card__label span {
  color: var(--wf-text-3);
  font-size: 9.5px;
  font-weight: 400;
}

.action-card__textarea {
  width: 100%;
  min-height: 74px;
  padding: 8px 9px;
  border: 1px solid var(--wf-border-strong);
  border-radius: 8px;
  outline: none;
  background: var(--wf-surface);
  color: var(--wf-text);
  font-size: 12px;
  line-height: 1.6;
  resize: vertical;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.action-card__textarea:focus {
  border-color: var(--wf-accent);
  box-shadow: 0 0 0 3px var(--wf-accent-ring);
}

.action-card__counter {
  display: block;
  margin-top: 3px;
  color: var(--wf-text-3);
  font-size: 9px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.action-card__select {
  width: 100%;
  height: 34px;
  padding: 0 9px;
  border: 1px solid var(--wf-border-strong);
  border-radius: 7px;
  outline: none;
  background: var(--wf-surface);
  color: var(--wf-text-2);
  font-size: 11.5px;
}

.action-card__select:focus {
  border-color: var(--wf-accent);
  box-shadow: 0 0 0 3px var(--wf-accent-ring);
}

.action-card__error {
  margin-top: 9px;
  padding: 7px 8px;
  border-radius: 6px;
  background: var(--wf-danger-soft);
  color: var(--wf-danger-strong);
  font-size: 10.5px;
  line-height: 1.5;
}

.action-card__buttons {
  display: flex;
  gap: 8px;
  margin-top: 13px;
}

.action-card__buttons .btn {
  flex: 1;
}

.action-card__footnote {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 9px;
  color: var(--wf-text-3);
  font-size: 9px;
  line-height: 1.45;
}

.action-card__transfer {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-top: 8px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--wf-accent);
  font-size: 10.5px;
  cursor: pointer;
}

.action-card__transfer:hover {
  color: var(--wf-accent-strong);
  text-decoration: underline;
}

.ops-card {
  padding: 14px 16px;
}

.ops-card__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.ops-card__head h3 {
  color: var(--wf-text);
  font-size: 12.5px;
  font-weight: 600;
}

.ops-card__head span {
  color: var(--wf-text-3);
  font-size: 9px;
}

.ops-card__buttons {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
}

.ops-card__hint {
  margin-top: 8px;
  color: var(--wf-text-3);
  font-size: 9.5px;
  line-height: 1.5;
}

.ops-card__migrate {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--wf-border);
}

.ops-card__migrate-label {
  color: var(--wf-text-2);
  font-size: 9.5px;
  font-weight: 600;
}

.ops-card__migrate-row {
  display: flex;
  gap: 6px;
}

.ops-card__migrate-row .input {
  flex: 1;
}

.ops-card__error {
  color: var(--wf-danger, #c0392b);
  font-size: 9.5px;
  line-height: 1.5;
}

.cc-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 10px 0 0;
  padding: 0;
  list-style: none;
}

.cc-list__item {
  display: flex;
  align-items: center;
  gap: 8px;
}

.cc-list__name {
  font-size: 11px;
  font-weight: 550;
}

.cc-list__meta {
  margin-left: auto;
  color: var(--wf-text-3);
  font-size: 9.5px;
}

.comment-card {
  overflow: hidden;
}

.comment-card__body {
  padding: 12px 16px 14px;
}

.comment-card__input {
  width: 100%;
  min-height: 64px;
  padding: 8px 9px;
  border: 1px solid var(--wf-border-strong);
  border-radius: 8px;
  outline: none;
  background: var(--wf-surface);
  color: var(--wf-text);
  font-size: 12px;
  line-height: 1.6;
  resize: vertical;
}

.comment-card__input:focus {
  border-color: var(--wf-accent);
  box-shadow: 0 0 0 3px var(--wf-accent-ring);
}

.comment-card__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 6px;
}

.comment-card__foot span {
  color: var(--wf-text-3);
  font-size: 9px;
  font-variant-numeric: tabular-nums;
}

.comment-card__error {
  margin-top: 6px;
  color: var(--wf-danger-strong);
  font-size: 10px;
  line-height: 1.5;
}

.attachment-card {
  overflow: hidden;
}

.attachment-card__input {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}

.attachment-card__body {
  padding: 10px 16px 12px;
}

.attachment-card__hint {
  margin: 0;
  color: var(--wf-text-3);
  font-size: 11px;
}

.attachment-card__error {
  margin: 8px 0 0;
  color: var(--wf-danger-strong);
  font-size: 10px;
  line-height: 1.5;
}

.attachment-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.attachment-list__item {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 6px 2px;
  border-radius: 7px;
}

.attachment-list__item:hover {
  background: var(--wf-surface-2);
}

.attachment-list__icon {
  display: grid;
  flex: none;
  width: 26px;
  height: 26px;
  place-items: center;
  border-radius: 7px;
  background: var(--wf-accent-soft);
  color: var(--wf-accent);
}

.attachment-list__meta {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 1px;
}

.attachment-list__name {
  overflow: hidden;
  padding: 0;
  border: none;
  background: none;
  color: var(--wf-text);
  font-size: 12px;
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.attachment-list__name:hover {
  color: var(--wf-accent);
  text-decoration: underline;
}

.attachment-list__sub {
  overflow: hidden;
  color: var(--wf-text-3);
  font-size: 9.5px;
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.attachment-list__remove {
  display: grid;
  flex: none;
  width: 22px;
  height: 22px;
  place-items: center;
  border: none;
  border-radius: 6px;
  background: none;
  color: var(--wf-text-3);
  cursor: pointer;
}

.attachment-list__remove:hover {
  background: var(--wf-danger-soft);
  color: var(--wf-danger-strong);
}

.modal {
  position: fixed;
  z-index: 100;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgba(16, 26, 51, 0.42);
  backdrop-filter: blur(2px);
}

.modal__panel {
  width: min(460px, 100%);
  max-height: min(84dvh, 680px);
  overflow-y: auto;
  padding: 20px;
  border-radius: 14px;
  background: var(--wf-surface);
  box-shadow: 0 24px 70px rgba(16, 26, 51, 0.28);
}

.modal__panel--compact {
  width: min(420px, 100%);
}

.modal__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.modal__eyebrow {
  color: var(--wf-accent);
  font-family: var(--wf-mono);
  font-size: 8.5px;
  font-weight: 600;
  letter-spacing: 0.14em;
}

.modal__head h2 {
  margin-top: 2px;
  color: var(--wf-text);
  font-size: 18px;
  font-weight: 650;
  letter-spacing: -0.02em;
}

.modal__lead {
  margin-top: 6px;
  color: var(--wf-text-3);
  font-size: 11px;
  line-height: 1.6;
}

.modal__label {
  display: flex;
  align-items: baseline;
  gap: 5px;
  margin-top: 14px;
  margin-bottom: 5px;
  color: var(--wf-text-2);
  font-size: 10.5px;
  font-weight: 550;
}

.modal__label span {
  color: var(--wf-text-3);
  font-size: 9.5px;
  font-weight: 400;
}

.modal__label em {
  color: var(--wf-danger);
  font-size: 9.5px;
  font-style: normal;
}

.modal__input,
.modal__textarea {
  width: 100%;
  padding: 8px 9px;
  border: 1px solid var(--wf-border-strong);
  border-radius: 8px;
  outline: none;
  background: var(--wf-surface);
  color: var(--wf-text);
  font-size: 12.5px;
  line-height: 1.6;
}

.modal__input {
  height: 36px;
}

.modal__textarea {
  resize: vertical;
}

.modal__input:focus,
.modal__textarea:focus {
  border-color: var(--wf-accent);
  box-shadow: 0 0 0 3px var(--wf-accent-ring);
}

.modal__people {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 220px;
  margin-top: 8px;
  overflow-y: auto;
}

.modal__empty {
  padding: 14px 8px;
  color: var(--wf-text-3);
  font-size: 11px;
  text-align: center;
}

.person-row {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 8px;
  padding: 7px 8px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--wf-text-2);
  text-align: left;
  cursor: pointer;
}

.person-row:hover {
  background: var(--wf-surface-2);
}

.person-row--active {
  border-color: rgba(51, 92, 255, 0.24);
  background: var(--wf-accent-soft);
  color: var(--wf-accent-strong);
}

.person-row__body {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  line-height: 1.35;
}

.person-row__body strong {
  font-size: 11.5px;
  font-weight: 600;
}

.person-row__body small {
  overflow: hidden;
  color: var(--wf-text-3);
  font-size: 9.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.modal__error {
  margin-top: 9px;
  padding: 7px 8px;
  border-radius: 6px;
  background: var(--wf-danger-soft);
  color: var(--wf-danger-strong);
  font-size: 10.5px;
  line-height: 1.5;
}

.modal__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}

.modal__actions .btn {
  min-width: 88px;
}

.settled-card {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 15px 16px;
}

.settled-card__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  flex: none;
  border-radius: 9px;
  background: var(--wf-accent-soft);
  color: var(--wf-accent);
}

.settled-card__icon--completed {
  background: var(--wf-green-soft);
  color: var(--wf-green);
}

.settled-card__icon--rejected {
  background: var(--wf-danger-soft);
  color: var(--wf-danger);
}

.settled-card h3 {
  color: var(--wf-text);
  font-size: 12px;
  font-weight: 600;
}

.settled-card p {
  margin-top: 2px;
  color: var(--wf-text-3);
  font-size: 10.5px;
  line-height: 1.55;
}

.timeline-card {
  overflow: hidden;
}

.card-header--compact {
  padding: 14px 16px 12px;
}

.timeline {
  padding: 16px 16px 18px;
}

.timeline__list {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 15px;
}

.timeline__list::before {
  position: absolute;
  z-index: 0;
  top: 7px;
  bottom: 6px;
  left: 10px;
  width: 1px;
  background: var(--wf-border);
  content: "";
}

.timeline__item {
  position: relative;
  z-index: 1;
  display: flex;
  gap: 10px;
  min-width: 0;
}

.timeline__dot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 21px;
  height: 21px;
  flex: none;
  margin-top: 1px;
  border: 1px solid var(--wf-border);
  border-radius: 50%;
  background: var(--wf-surface);
  color: var(--wf-text-3);
}

.timeline__item--green .timeline__dot {
  border-color: rgba(22, 132, 91, 0.2);
  background: var(--wf-green-soft);
  color: var(--wf-green);
}

.timeline__item--red .timeline__dot {
  border-color: rgba(217, 72, 72, 0.2);
  background: var(--wf-danger-soft);
  color: var(--wf-danger);
}

.timeline__item--blue .timeline__dot {
  border-color: rgba(51, 92, 255, 0.18);
  background: var(--wf-accent-soft);
  color: var(--wf-accent);
}

.timeline__item--violet .timeline__dot {
  border-color: #e7defa;
  background: #f2edff;
  color: #6d4bc4;
}

.timeline__item--amber .timeline__dot {
  border-color: #f0dfbe;
  background: var(--wf-amber-soft);
  color: var(--wf-amber);
}

.timeline__content {
  min-width: 0;
  flex: 1;
  padding-top: 1px;
}

.timeline__top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.timeline__type {
  color: var(--wf-text);
  font-size: 10.5px;
  font-weight: 600;
}

.timeline__top time {
  flex: none;
  color: var(--wf-text-3);
  font-size: 9px;
  font-variant-numeric: tabular-nums;
}

.timeline__summary {
  margin-top: 1px;
  color: var(--wf-text-2);
  font-size: 11px;
  line-height: 1.55;
  word-break: break-word;
}

.timeline__actor {
  margin-top: 1px;
  color: var(--wf-text-3);
  font-size: 9.5px;
}

.timeline__note {
  margin: 6px 0 0;
  padding: 6px 8px;
  border-left: 2px solid var(--wf-border-strong);
  border-radius: 0 5px 5px 0;
  background: var(--wf-surface-2);
  color: var(--wf-text-2);
  font-size: 10.5px;
  line-height: 1.6;
  word-break: break-word;
}

.timeline__pending {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin-top: 15px;
  padding: 10px;
  border: 1px dashed rgba(51, 92, 255, 0.3);
  border-radius: 8px;
  background: var(--wf-accent-soft);
}

.timeline__pending-dot {
  width: 7px;
  height: 7px;
  flex: none;
  margin-top: 4px;
  border-radius: 50%;
  background: var(--wf-accent);
  box-shadow: 0 0 0 3px rgba(51, 92, 255, 0.13);
  animation: pending-pulse 1.8s ease-in-out infinite;
}

.timeline__pending p {
  color: var(--wf-accent-strong);
  font-size: 10.5px;
  font-weight: 600;
}

.timeline__pending span {
  color: var(--wf-text-3);
  font-size: 9.5px;
}

.timeline__empty {
  padding: 24px 16px;
  color: var(--wf-text-3);
  font-size: 11px;
  text-align: center;
}

@keyframes pending-pulse {
  50% {
    box-shadow: 0 0 0 6px rgba(51, 92, 255, 0.05);
  }
}

@media (max-width: 1120px) {
  .meta-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    row-gap: 12px;
  }

  .detail__grid,
  .detail-skeleton__grid {
    grid-template-columns: minmax(0, 1fr) 310px;
  }
}

@media (max-width: 900px) {
  .detail {
    gap: 10px;
  }

  .detail--has-action {
    padding-bottom: 236px;
  }

  .detail__breadcrumb {
    font-size: 10.5px;
  }

  .instance-header {
    padding: 15px 14px 13px;
    border-radius: 12px;
  }

  .instance-header__title-line {
    align-items: flex-start;
    gap: 8px;
  }

  .instance-header__title-line h2 {
    font-size: 18px;
    line-height: 1.35;
  }

  .instance-header__subtitle {
    font-size: 10.5px;
    line-height: 1.5;
  }

  .instance-header__flag {
    font-size: 9.5px;
  }

  .meta-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 11px 14px;
    margin-top: 13px;
    padding-top: 12px;
  }

  .meta dt {
    font-size: 9px;
  }

  .meta dd {
    font-size: 11px;
  }

  .meta:nth-child(5) {
    display: none;
  }

  .detail__grid {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .detail__main,
  .detail__aside {
    width: 100%;
  }

  .detail__aside {
    position: static;
    gap: 12px;
  }

  .form-card {
    border-radius: 12px;
  }

  .card-header {
    padding: 13px 14px 11px;
  }

  .card-header__hint {
    display: none;
  }

  .form-card__body {
    padding: 14px 14px 4px;
  }

  .settled-card {
    border-radius: 12px;
  }

  .action-card {
    position: fixed;
    z-index: 45;
    right: 8px;
    bottom: calc(8px + env(safe-area-inset-bottom));
    left: 8px;
    max-height: 44dvh;
    overflow-y: auto;
    padding: 12px;
    border-radius: 13px;
    border-color: rgba(51, 92, 255, 0.3);
    box-shadow: 0 8px 40px rgba(23, 32, 51, 0.22);
  }

  .action-card__header {
    align-items: center;
  }

  .action-card__eyebrow {
    display: none;
  }

  .action-card__header h3 {
    margin-top: 0;
    font-size: 14px;
  }

  .action-card__meta {
    margin-top: 1px;
  }

  .action-card__label {
    margin-top: 9px;
  }

  .action-card__textarea {
    min-height: 56px;
    max-height: 88px;
    font-size: 13px;
  }

  .action-card__counter,
  .action-card__footnote {
    display: none;
  }

  .action-card__buttons {
    margin-top: 9px;
  }

  .action-card__buttons .btn {
    height: 38px;
  }

  .timeline-card {
    border-radius: 12px;
  }

  .detail--has-action .timeline-card {
    margin-bottom: 0;
  }

  .detail-skeleton__header {
    height: 190px;
  }

  .detail-skeleton__grid {
    display: flex;
    flex-direction: column;
  }

  .detail-skeleton__block {
    height: 420px;
  }

  .detail-skeleton__side {
    height: 260px;
  }
}
</style>
