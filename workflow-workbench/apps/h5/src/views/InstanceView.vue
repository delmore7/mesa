<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { diffFormData, FormRenderer } from "@workflow/form-runtime";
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
  type DefinitionVersion,
  type DirectoryUser,
  type InstanceDetail,
  type InstanceFormResponse,
  type TimelineEntry,
  type TimelinePage,
} from "@workflow/client";
import MAvatar from "../components/MAvatar.vue";
import MButton from "../components/MButton.vue";
import MIcon from "../components/MIcon.vue";
import MNavBar from "../components/MNavBar.vue";
import MSheet from "../components/MSheet.vue";
import MStatusTag from "../components/MStatusTag.vue";
import { pushToast } from "../composables/useToast.ts";
import { session } from "../stores/session.ts";

interface FormExposed {
  validate: () => ValidationIssue[];
  getSubmission: () => Record<string, unknown>;
}

type SheetName = "" | "approve" | "reject" | "transfer" | "more" | "withdraw" | "cancel" | "comment" | "sign";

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
const sheet = ref<SheetName>("");

const transferQuery = ref("");
const transferMembers = ref<DirectoryUser[]>([]);
const transferTarget = ref<DirectoryUser | null>(null);
const transferOpinion = ref("");
const transferLoading = ref(false);
const transferError = ref("");
const transferSubmitting = ref(false);

const confirmReason = ref("");
const confirmError = ref("");
const confirmSubmitting = ref(false);

const urgeSubmitting = ref(false);

const commentText = ref("");
const commentError = ref("");
const commentSubmitting = ref(false);

const attachments = ref<AttachmentItem[]>([]);
const attachmentsLoading = ref(false);
const attachmentError = ref("");
const attachmentUploading = ref(false);
const attachmentDeleting = ref<string | null>(null);
const attachmentDownloading = ref<string | null>(null);
const attachmentInput = ref<HTMLInputElement | null>(null);
const maxAttachmentBytes = 20 * 1024 * 1024;

let transferSearchTimer: number | undefined;
let controller: AbortController | null = null;

const pendingTask = computed(() => {
  const subject = session.identity?.subject;
  return (
    detail.value?.tasks.find(
      (task) => task.status === "pending" && (!subject || task.assignee?.id === subject),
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
  () => Boolean(pendingTask.value) && detail.value?.allowedActions.includes("reject") === true,
);

const isRunning = computed(() => detail.value?.status === "running");
const showActionBar = computed(() => Boolean(pendingTask.value) && isRunning.value);

const isInitiator = computed(
  () => Boolean(detail.value) && detail.value?.applicant.id === session.identity?.subject,
);
const isAdmin = computed(
  () => session.identity?.roles.some((role) => ["tenant_admin", "admin"].includes(role.code)) ?? false,
);

const canTransfer = computed(() => pendingTask.value?.allowedActions.includes("transfer") === true);
const signMode = ref<"add" | "remove">("add");
const signSelected = ref<DirectoryUser[]>([]);
const signOpinion = ref("");
const signError = ref("");
const signSubmitting = ref(false);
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
      id: task.assignee!.id,
      name: task.assignee!.name,
      avatarUrl: task.assignee!.avatarUrl ?? null,
      username: null,
      email: null,
      mobile: null,
      status: "active" as const,
      roles: [],
      orgUnits: [],
    }));
});
const canAddSignatory = computed(
  () => pendingTask.value !== null && isRunning.value && pendingTask.value.mode !== "any",
);
const canRemoveSignatory = computed(
  () => pendingTask.value !== null && isRunning.value && removeCandidates.value.length > 0,
);
const myApprovedTask = computed(
  () =>
    detail.value?.tasks.find(
      (task) =>
        task.status === "approved" &&
        (task.actedBy?.id === session.identity?.subject ||
          task.assignee?.id === session.identity?.subject),
    ) ?? null,
);
const canUrge = computed(() => isRunning.value && Boolean(detail.value));
const canWithdraw = computed(
  () =>
    isRunning.value &&
    isInitiator.value &&
    detail.value?.allowedActions.includes("withdraw") === true,
);
const canCancel = computed(
  () => isRunning.value && isAdmin.value && detail.value?.allowedActions.includes("cancel") === true,
);
const canComment = computed(() => Boolean(detail.value));
const hasMoreActions = computed(
  () => canUrge.value || canTransfer.value || canWithdraw.value || canCancel.value || canComment.value,
);
const confirmAction = computed<"withdraw" | "cancel" | null>(() => {
  if (sheet.value === "withdraw" || sheet.value === "cancel") return sheet.value;
  return null;
});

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

const moreActions = computed(() => {
  const actions: Array<{ key: string; icon: string; label: string; hint: string; tone?: string }> = [];
  if (canTransfer.value) {
    actions.push({
      key: "transfer",
      icon: "send",
      label: "转交任务",
      hint: "交给其他同事继续处理当前节点",
    });
  }
  if (canAddSignatory.value) {
    actions.push({
      key: "add-sign",
      icon: "cc",
      label: "加签",
      hint: "邀请同事参与当前节点会签",
    });
  }
  if (canRemoveSignatory.value) {
    actions.push({
      key: "remove-sign",
      icon: "close",
      label: "减签",
      hint: "移除当前节点其他待办人",
    });
  }
  if (myApprovedTask.value) {
    actions.push({
      key: "withdraw-approval",
      icon: "clock",
      label: "撤回我的同意",
      hint: "在节点结束前撤回已提交的同意",
    });
  }
  if (canUrge.value) {
    actions.push({ key: "urge", icon: "bell", label: "催办", hint: "提醒当前审批人尽快处理" });
  }
  if (canWithdraw.value) {
    actions.push({
      key: "withdraw",
      icon: "arrow-left",
      label: "撤销流程",
      hint: "结束流程并取消所有待办",
      tone: "danger",
    });
  }
  if (canCancel.value) {
    actions.push({
      key: "cancel",
      icon: "close",
      label: "取消流程",
      hint: "管理员操作，流程立即结束",
      tone: "danger",
    });
  }
  actions.push({ key: "comment", icon: "file", label: "写评论", hint: "同步写入流转记录" });
  return actions;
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
  const value = entry.detail ?? {};
  const note = value.opinion ?? value.content ?? value.message ?? value.reason ?? value.title;
  return typeof note === "string" ? note : "";
}

function personIdsForForm(form: WorkflowForm, data: Record<string, unknown>): string[] {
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

async function preloadLookups(form: WorkflowForm, data: Record<string, unknown>): Promise<void> {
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
    const [instance, timelinePage, definitions] = await Promise.all([
      api.getInstance(id.value, abort.signal),
      api.getTimeline(id.value, abort.signal),
      api.listDefinitions(abort.signal).catch(() => null),
    ]);
    if (abort.signal.aborted) return;

    detail.value = instance;
    timeline.value = timelinePage;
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

    await preloadLookups(form.form, form.data);
    if (abort.signal.aborted) return;

    formResponse.value = form;
    originalData.value = JSON.parse(JSON.stringify(form.data)) as Record<string, unknown>;
    definitionVersion.value = version;
    document.title = `${instance.title} · Workflow`;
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

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiError
    ? error.message
    : error instanceof Error
      ? error.message
      : fallback;
}

function handleUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

function closeSheet(): void {
  sheet.value = "";
}

function openSheet(name: Exclude<SheetName, "">): void {
  if (name === "approve" || name === "reject") actionError.value = "";
  if (name === "withdraw" || name === "cancel") {
    confirmReason.value = "";
    confirmError.value = "";
  }
  if (name === "comment") commentError.value = "";
  sheet.value = name;
  if (name === "transfer") {
    transferQuery.value = "";
    transferTarget.value = null;
    transferOpinion.value = "";
    transferError.value = "";
    void runTransferSearch("");
  }
  if (name === "sign") {
    signSelected.value = [];
    signOpinion.value = "";
    signError.value = "";
    if (signMode.value === "add") void runTransferSearch("");
  }
}

async function submitSign(): Promise<void> {
  if (!detail.value || !pendingTask.value || signSubmitting.value) return;
  if (!signSelected.value.length) {
    signError.value = signMode.value === "add" ? "请选择要加签的人员。" : "请选择要减签的人员。";
    return;
  }
  signSubmitting.value = true;
  signError.value = "";
  try {
    const userIds = signSelected.value.map((user) => user.id);
    if (signMode.value === "add") {
      await api.addSignatory(detail.value.id, {
        taskId: pendingTask.value.id,
        userIds,
        opinion: signOpinion.value.trim() || undefined,
      });
    } else {
      // 契约 remove-signatory 是单 userId：多选时逐个调用（逐条幂等）。
      for (const user of signSelected.value) {
        await api.removeSignatory(detail.value.id, {
          taskId: pendingTask.value.id,
          userId: user.id,
          opinion: signOpinion.value.trim() || undefined,
        });
      }
    }
    pushToast({
      tone: "success",
      title: signMode.value === "add" ? "已加签" : "已减签",
      message: signMode.value === "add" ? "已邀请同事参与审批。" : "已移除对应待办。",
    });
    closeSheet();
    await load();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    signError.value = messageOf(error, "操作失败，请重试。");
  } finally {
    signSubmitting.value = false;
  }
}

async function submitWithdrawApproval(): Promise<void> {
  if (!detail.value || !myApprovedTask.value || signSubmitting.value) return;
  signSubmitting.value = true;
  try {
    await api.withdrawApproval(detail.value.id, { taskId: myApprovedTask.value.id });
    pushToast({ tone: "success", title: "已撤回审批", message: "任务已回到你的待办。" });
    await load();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    pushToast({ tone: "error", title: "撤回失败", message: messageOf(error, "请稍后重试。") });
  } finally {
    signSubmitting.value = false;
  }
}

async function refreshTimeline(): Promise<void> {
  if (!detail.value) return;
  try {
    timeline.value = await api.getTimeline(detail.value.id);
  } catch {
    // Keep the current timeline; the next refresh will retry.
  }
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
    closeSheet();
    pushToast({ tone: "success", title: "已同意", message: "审批结果已提交，流程状态已更新。" });
    await load();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    if (error instanceof ApiError && error.status === 409) {
      pushToast({ tone: "error", title: "任务状态已变化", message: error.message });
      closeSheet();
      await load();
      return;
    }
    actionError.value = messageOf(error, "提交失败，请重试。");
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
    closeSheet();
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
      closeSheet();
      await load();
      return;
    }
    actionError.value = messageOf(error, "提交失败，请重试。");
  } finally {
    submitting.value = null;
  }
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
    closeSheet();
    pushToast({
      tone: "success",
      title: "已转交",
      message: `任务已转交给 ${target.name}，由其继续处理。`,
    });
    await load();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    if (error instanceof ApiError && error.status === 409) {
      pushToast({ tone: "error", title: "任务状态已变化", message: error.message });
      closeSheet();
      await load();
      return;
    }
    transferError.value = messageOf(error, "转交失败，请重试。");
  } finally {
    transferSubmitting.value = false;
  }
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
    closeSheet();
    pushToast({
      tone: "success",
      title: action === "withdraw" ? "已撤销" : "已取消",
      message: "流程已结束，当前待办已同步取消。",
    });
    await load();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    if (error instanceof ApiError && error.status === 409) {
      pushToast({ tone: "error", title: "流程状态已变化", message: error.message });
      closeSheet();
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
  closeSheet();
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
    pushToast({ tone: "error", title: "催办失败", message: messageOf(error, "请稍后重试。") });
  } finally {
    urgeSubmitting.value = false;
  }
}

const canManageAttachment = computed(
  () => Boolean(detail.value) && detail.value?.status === "running" && Boolean(formResponse.value),
);

function canDeleteAttachment(item: AttachmentItem): boolean {
  if (!detail.value) return false;
  return item.uploader?.id === session.identity?.subject || canManageAttachment.value;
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
    attachmentError.value = messageOf(error, "附件加载失败。");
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
    const uploaded = await api.uploadAttachment(file, detail.value.id, "attachment");
    attachments.value = [
      {
        ...uploaded,
        instanceId: detail.value.id,
        fieldId: "attachment",
        uploader: { id: session.identity?.subject ?? "", name: session.identity?.name ?? null },
      },
      ...attachments.value,
    ];
    pushToast({ tone: "success", title: "附件已上传", message: file.name });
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
    pushToast({ tone: "success", title: "附件已删除", message: item.name });
  } catch (error) {
    if (handleUnauthorized(error)) return;
    attachmentError.value = messageOf(error, "附件删除失败，请重试。");
  } finally {
    attachmentDeleting.value = null;
  }
}

async function sendComment(): Promise<void> {
  if (!detail.value || commentSubmitting.value) return;
  const content = commentText.value.trim();
  if (!content) {
    commentError.value = "请输入评论内容。";
    return;
  }
  commentSubmitting.value = true;
  commentError.value = "";
  try {
    await api.comment(detail.value.id, content);
    commentText.value = "";
    closeSheet();
    await refreshTimeline();
    pushToast({ tone: "success", title: "已发表评论", message: "评论已写入流转记录。" });
  } catch (error) {
    if (handleUnauthorized(error)) return;
    commentError.value = messageOf(error, "评论发送失败，请重试。");
  } finally {
    commentSubmitting.value = false;
  }
}

function toggleSign(user: DirectoryUser): void {
  const index = signSelected.value.findIndex((item) => item.id === user.id);
  if (index >= 0) signSelected.value.splice(index, 1);
  else signSelected.value = [...signSelected.value, user];
}

function runMoreAction(key: string): void {
  if (key === "urge") {
    void urge();
    return;
  }
  if (key === "withdraw-approval") {
    void submitWithdrawApproval();
    return;
  }
  if (key === "add-sign" || key === "remove-sign") {
    openSheet("sign");
    signMode.value = key === "add-sign" ? "add" : "remove";
    return;
  }
  if (key === "transfer" || key === "withdraw" || key === "cancel" || key === "comment") {
    openSheet(key);
  }
}

function goBack(): void {
  if (window.history.length > 1) router.back();
  else void router.push("/home/todo");
}

watch(
  id,
  () => {
    sheet.value = "";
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
</script>

<template>
  <div class="detail">
    <MNavBar
      :title="detail?.title ?? '审批详情'"
      :subtitle="definitionName"
      back
      @back="goBack"
    >
      <template #right>
        <button
          v-if="detail && hasMoreActions"
          type="button"
          class="m-navbar__action"
          aria-label="更多操作"
          @click="openSheet('more')"
        >
          <MIcon name="more" :size="20" />
        </button>
      </template>
    </MNavBar>

    <div v-if="loading" class="detail-skeleton" aria-label="正在加载审批详情">
      <div class="m-skeleton" style="height: 128px"></div>
      <div class="m-skeleton" style="height: 300px"></div>
      <div class="m-skeleton" style="height: 180px"></div>
    </div>

    <main v-else-if="loadError" class="m-page">
      <div class="detail-error">
        <MIcon name="alert-circle" :size="34" />
        <strong>无法打开审批详情</strong>
        <p>{{ loadError }}</p>
        <div class="detail-error__actions">
          <MButton variant="ghost" size="sm" @click="load">重试</MButton>
          <MButton variant="plain" size="sm" @click="goBack">返回</MButton>
        </div>
      </div>
    </main>

    <main
      v-else-if="detail"
      class="m-page"
      :class="{ 'm-page--actionbar': showActionBar }"
    >
      <section class="summary" :class="{ 'summary--pending': showActionBar }">
        <div class="summary__top">
          <span class="summary__pill">
            {{ showActionBar ? "待你审批" : isRunning ? "进行中" : "已归档" }}
          </span>
          <MStatusTag :status="detail.status" size="sm" />
        </div>

        <h1 class="summary__title">{{ detail.title }}</h1>
        <p class="summary__meta">
          {{ definitionName }}
          <span>·</span>
          v{{ detail.definitionVersion }}
          <template v-if="detail.businessKey">
            <span>·</span>
            <span class="m-mono">{{ detail.businessKey }}</span>
          </template>
        </p>

        <div v-if="showActionBar && pendingTask" class="summary__task">
          <span class="summary__node-dot" aria-hidden="true"></span>
          <div class="summary__task-copy">
            <strong>{{ pendingTask.nodeName }}</strong>
            <span>{{ subtaskModeLabel }} · {{ currentTaskMeta }}</span>
          </div>
        </div>

        <div class="summary__foot">
          <span class="summary__person">
            <MAvatar :name="detail.applicant.name" :size="26" />
            {{ detail.applicant.name }}
          </span>
          <span class="summary__time">{{ formatRelative(detail.startedAt) }}发起</span>
        </div>

        <dl class="summary__grid">
          <div>
            <dt>当前节点</dt>
            <dd>
              <template v-if="isRunning && detail.currentNodeName">
                {{ detail.currentNodeName }}
              </template>
              <template v-else>流程已结束</template>
            </dd>
          </div>
          <div>
            <dt>发起时间</dt>
            <dd>{{ formatDateTime(detail.startedAt) }}</dd>
          </div>
          <div>
            <dt>最后更新</dt>
            <dd>{{ formatDateTime(detail.updatedAt) }}</dd>
          </div>
          <div>
            <dt>表单版本</dt>
            <dd class="m-mono">{{ detail.formKey }}@{{ detail.formVersion }}</dd>
          </div>
        </dl>
      </section>

      <section class="m-card form-card">
        <header class="section-head">
          <div>
            <h2>申请信息</h2>
            <p>{{ formResponse?.form.name ?? "运行时表单" }} · v{{ formResponse?.form.version ?? detail.formVersion }}</p>
          </div>
          <span class="section-head__hint">
            <MIcon name="lock" :size="12" />
            服务端裁剪
          </span>
        </header>
        <div v-if="formResponse" class="form-card__body m-form">
          <FormRenderer
            ref="formRef"
            :form="formResponse.form"
            :model-value="formResponse.data"
            :field-access="formResponse.fields"
            :lookups="lookups"
          />
        </div>
      </section>

      <section v-if="!showActionBar && detail" class="settled">
        <span class="settled__icon" :class="`settled__icon--${detail.status}`">
          <MIcon :name="detail.status === 'completed' ? 'check' : 'clock'" :size="18" />
        </span>
        <div>
          <strong>{{ isRunning ? "当前没有待你处理的任务" : "流程已结束" }}</strong>
          <p>
            {{
              isRunning
                ? "任务可能已流转至其他审批人，或你只有查看权限。"
                : "此实例已归档，仅保留查看与流转记录。"
            }}
          </p>
        </div>
      </section>

      <section class="m-card attachment-card">
        <header class="section-head">
          <div>
            <h2>附件</h2>
            <p>{{ attachments.length }} 个文件</p>
          </div>
          <button
            v-if="canManageAttachment"
            type="button"
            class="section-head__link m-press"
            :disabled="attachmentUploading"
            @click="pickAttachment"
          >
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
            {{ canManageAttachment ? "暂无附件，可上传审批材料。" : "该流程没有附件。" }}
          </p>
          <ul v-else class="attachment-list">
            <li v-for="item in attachments" :key="item.id" class="attachment-list__item">
              <span class="attachment-list__icon"><MIcon name="file" :size="15" /></span>
              <button
                type="button"
                class="attachment-list__meta m-press"
                :disabled="attachmentDownloading === item.id"
                @click="saveAttachment(item)"
              >
                <span class="attachment-list__name">{{ item.name }}</span>
                <span class="attachment-list__sub">
                  {{ formatBytes(item.size) }} · {{ formatRelative(item.createdAt) }}
                </span>
              </button>
              <button
                v-if="canDeleteAttachment(item)"
                type="button"
                class="attachment-list__remove m-press"
                :disabled="attachmentDeleting === item.id"
                :aria-label="`删除 ${item.name}`"
                @click="removeAttachment(item)"
              >
                <MIcon name="close" :size="14" />
              </button>
            </li>
          </ul>
          <p v-if="attachmentError" class="attachment-card__error" role="alert">
            {{ attachmentError }}
          </p>
        </div>
      </section>

      <section class="m-card timeline-card">
        <header class="section-head">
          <div>
            <h2>流转记录</h2>
            <p>{{ timeline?.items.length ?? 0 }} 条记录</p>
          </div>
          <button
            v-if="canComment"
            type="button"
            class="section-head__link m-press"
            @click="openSheet('comment')"
          >
            写评论
          </button>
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
                <MIcon :name="timelineIcon(entry.type)" :size="11" />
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
              <span>
                {{
                  pendingTask.dueAt
                    ? `到期 ${formatDateTime(pendingTask.dueAt)}`
                    : "未设置截止时间"
                }}
              </span>
            </div>
          </div>
        </div>
        <p v-else class="timeline__empty">暂无流转记录</p>
      </section>

      <p class="detail-footnote">
        <MIcon name="lock" :size="12" />
        权限与字段可见性由服务端判定，操作会写入流转记录。
      </p>
    </main>

    <div v-if="showActionBar" class="actionbar">
      <div class="actionbar__inner">
        <button
          type="button"
          class="actionbar__more m-press"
          aria-label="更多操作"
          @click="openSheet('more')"
        >
          <MIcon name="more" :size="20" />
        </button>
        <MButton variant="danger" :disabled="!canReject" @click="openSheet('reject')">驳回</MButton>
        <MButton variant="primary" block :disabled="!canApprove" @click="openSheet('approve')">
          同意
        </MButton>
      </div>
    </div>

    <MSheet
      :open="sheet === 'approve'"
      :closable="submitting === null"
      :mask-closable="submitting === null"
      title="同意审批"
      :subtitle="pendingTask ? `${pendingTask.nodeName} · ${subtaskModeLabel}` : ''"
      @update:open="(value) => !value && closeSheet()"
    >
      <template v-if="pendingTask">
        <p class="sheet-meta">{{ currentTaskMeta }}</p>
        <label class="m-label" for="m-approve-opinion">
          审批意见
          <em v-if="opinionRequired">必填</em>
          <span v-else>选填</span>
        </label>
        <textarea
          id="m-approve-opinion"
          v-model="opinion"
          class="m-textarea"
          maxlength="2000"
          :placeholder="opinionRequired ? '请填写审批意见' : '可补充说明，将写入流转记录'"
        />
        <p class="sheet-counter">{{ opinion.length }}/2000</p>
        <p v-if="actionError" class="m-error" role="alert">{{ actionError }}</p>
      </template>
      <template #footer>
        <MButton variant="plain" :disabled="submitting !== null" @click="closeSheet">取消</MButton>
        <MButton
          variant="primary"
          :loading="submitting === 'approve'"
          :disabled="!canApprove || submitting !== null"
          @click="approve"
        >
          确认同意
        </MButton>
      </template>
    </MSheet>

    <MSheet
      :open="sheet === 'reject'"
      :closable="submitting === null"
      :mask-closable="submitting === null"
      title="驳回"
      :subtitle="pendingTask ? pendingTask.nodeName : ''"
      @update:open="(value) => !value && closeSheet()"
    >
      <label class="m-label" for="m-reject-opinion">
        驳回意见
        <em>必填</em>
      </label>
      <textarea
        id="m-reject-opinion"
        v-model="opinion"
        class="m-textarea"
        maxlength="2000"
        placeholder="说明驳回原因，将同步给发起人"
      />
      <p class="sheet-counter">{{ opinion.length }}/2000</p>

      <template v-if="rejectTargets.length">
        <label class="m-label sheet-label" for="m-reject-target">驳回后返回</label>
        <select id="m-reject-target" v-model="rejectTarget" class="m-select">
          <option value="">终止流程</option>
          <option v-for="target in rejectTargets" :key="target.value" :value="target.value">
            {{ target.label }}
          </option>
        </select>
        <p class="m-help">选择节点会退回到该审批环节；留空则直接终止。</p>
      </template>

      <p v-if="actionError" class="m-error" role="alert">{{ actionError }}</p>
      <template #footer>
        <MButton variant="plain" :disabled="submitting !== null" @click="closeSheet">取消</MButton>
        <MButton
          variant="danger"
          :loading="submitting === 'reject'"
          :disabled="!canReject || submitting !== null"
          @click="reject"
        >
          确认驳回
        </MButton>
      </template>
    </MSheet>

    <MSheet
      :open="sheet === 'transfer'"
      :closable="!transferSubmitting"
      :mask-closable="!transferSubmitting"
      title="转交任务"
      :subtitle="pendingTask ? `${pendingTask.nodeName} 将由同事继续处理` : ''"
      @update:open="(value) => !value && closeSheet()"
    >
      <label class="m-label" for="m-transfer-search">接收人</label>
      <input
        id="m-transfer-search"
        v-model="transferQuery"
        class="m-input"
        type="search"
        placeholder="搜索姓名或邮箱"
        autocomplete="off"
        @input="queueTransferSearch"
      />

      <div class="people">
        <p v-if="transferLoading" class="people__empty">正在加载成员…</p>
        <p v-else-if="!transferMembers.length" class="people__empty">没有匹配的成员</p>
        <template v-else>
          <button
            v-for="member in transferMembers"
            :key="member.id"
            type="button"
            class="person-row m-press"
            :class="{ 'person-row--active': transferTarget?.id === member.id }"
            @click="transferTarget = member"
          >
            <MAvatar :name="member.name" :size="36" />
            <span class="person-row__body">
              <strong>{{ member.name }}</strong>
              <small>{{ member.email || member.username || member.id }}</small>
            </span>
            <MIcon v-if="transferTarget?.id === member.id" name="check" :size="16" />
          </button>
        </template>
      </div>

      <label class="m-label sheet-label" for="m-transfer-opinion">
        说明
        <span>选填</span>
      </label>
      <textarea
        id="m-transfer-opinion"
        v-model="transferOpinion"
        class="m-textarea"
        maxlength="2000"
        placeholder="补充转交原因"
      />

      <p v-if="transferError" class="m-error" role="alert">{{ transferError }}</p>

      <template #footer>
        <MButton variant="plain" :disabled="transferSubmitting" @click="closeSheet">取消</MButton>
        <MButton
          variant="primary"
          :loading="transferSubmitting"
          :disabled="!transferTarget || transferSubmitting"
          @click="submitTransfer"
        >
          确认转交
        </MButton>
      </template>
    </MSheet>

    <MSheet
      :open="sheet === 'sign'"
      :closable="!signSubmitting"
      :mask-closable="!signSubmitting"
      :title="signMode === 'add' ? '加签' : '减签'"
      :subtitle="pendingTask ? pendingTask.nodeName : ''"
      @update:open="(value) => !value && closeSheet()"
    >
      <template v-if="signMode === 'add'">
        <label class="m-label" for="m-sign-search">搜索成员</label>
        <input
          id="m-sign-search"
          v-model="transferQuery"
          class="m-input"
          type="search"
          placeholder="搜索姓名或邮箱"
          autocomplete="off"
          @input="queueTransferSearch"
        />
        <div class="people">
          <p v-if="transferLoading" class="people__empty">正在加载成员…</p>
          <p v-else-if="!transferMembers.length" class="people__empty">没有匹配的成员</p>
          <template v-else>
            <button
              v-for="member in transferMembers"
              :key="member.id"
              type="button"
              class="person-row m-press"
              :class="{ 'person-row--active': signSelected.some((item) => item.id === member.id) }"
              @click="toggleSign(member)"
            >
              <MAvatar :name="member.name" :size="36" />
              <span class="person-row__body">
                <strong>{{ member.name }}</strong>
                <small>{{ member.email || member.username || member.id }}</small>
              </span>
              <MIcon
                v-if="signSelected.some((item) => item.id === member.id)"
                name="check"
                :size="16"
              />
            </button>
          </template>
        </div>
      </template>
      <template v-else>
        <div class="people">
          <p v-if="!removeCandidates.length" class="people__empty">当前节点没有其他待办人</p>
          <button
            v-for="member in removeCandidates"
            :key="member.id"
            type="button"
            class="person-row m-press"
            :class="{ 'person-row--active': signSelected.some((item) => item.id === member.id) }"
            @click="toggleSign(member)"
          >
            <MAvatar :name="member.name" :size="36" />
            <span class="person-row__body">
              <strong>{{ member.name }}</strong>
              <small>{{ member.email || member.username || member.id }}</small>
            </span>
            <MIcon
              v-if="signSelected.some((item) => item.id === member.id)"
              name="check"
              :size="16"
            />
          </button>
        </div>
      </template>

      <label class="m-label sheet-label" for="m-sign-opinion">
        说明
        <span>选填</span>
      </label>
      <textarea
        id="m-sign-opinion"
        v-model="signOpinion"
        class="m-textarea"
        maxlength="2000"
        :placeholder="signMode === 'add' ? '补充加签说明' : '补充减签说明'"
      />

      <p v-if="signError" class="m-error" role="alert">{{ signError }}</p>

      <template #footer>
        <MButton variant="plain" :disabled="signSubmitting" @click="closeSheet">取消</MButton>
        <MButton
          variant="primary"
          :loading="signSubmitting"
          :disabled="!signSelected.length"
          @click="submitSign"
        >
          {{ signMode === "add" ? "确认加签" : "确认减签" }}
        </MButton>
      </template>
    </MSheet>

    <MSheet
      :open="sheet === 'more'"
      title="流程操作"
      subtitle="操作由服务端授权"
      @update:open="(value) => !value && closeSheet()"
    >
      <div class="more-actions">
        <button
          v-for="action in moreActions"
          :key="action.key"
          type="button"
          class="more-row m-press"
          :class="{ 'more-row--danger': action.tone === 'danger' }"
          :disabled="action.key === 'urge' && urgeSubmitting"
          @click="runMoreAction(action.key)"
        >
          <span class="more-row__icon">
            <MIcon :name="action.icon" :size="18" />
          </span>
          <span class="more-row__copy">
            <strong>{{ action.label }}</strong>
            <small>{{ action.key === 'urge' && urgeSubmitting ? '正在催办…' : action.hint }}</small>
          </span>
          <MIcon name="chevron-right" :size="16" class="more-row__chevron" />
        </button>
      </div>
    </MSheet>

    <MSheet
      :open="sheet === 'withdraw' || sheet === 'cancel'"
      :closable="!confirmSubmitting"
      :mask-closable="!confirmSubmitting"
      :title="confirmAction === 'withdraw' ? '撤销流程' : '取消流程'"
      @update:open="(value) => !value && closeSheet()"
    >
      <p class="confirm-lead">
        {{
          confirmAction === "withdraw"
            ? "撤销后流程立即结束，所有待办会被取消。该操作会写入流转记录，且不可恢复。"
            : "取消后流程立即结束，所有待办会被取消。该操作会写入流转记录，且不可恢复。"
        }}
      </p>
      <label class="m-label" for="m-confirm-reason">
        原因
        <em>必填</em>
      </label>
      <textarea
        id="m-confirm-reason"
        v-model="confirmReason"
        class="m-textarea"
        maxlength="2000"
        :placeholder="confirmAction === 'withdraw' ? '说明撤销原因' : '说明取消原因'"
      />
      <p v-if="confirmError" class="m-error" role="alert">{{ confirmError }}</p>
      <template #footer>
        <MButton variant="plain" :disabled="confirmSubmitting" @click="closeSheet">返回</MButton>
        <MButton
          variant="danger"
          :loading="confirmSubmitting"
          :disabled="confirmSubmitting || !confirmReason.trim()"
          @click="submitConfirm"
        >
          确认{{ confirmAction === "withdraw" ? "撤销" : "取消" }}
        </MButton>
      </template>
    </MSheet>

    <MSheet
      :open="sheet === 'comment'"
      :closable="!commentSubmitting"
      :mask-closable="!commentSubmitting"
      title="写评论"
      subtitle="评论会同步写入流转记录"
      @update:open="(value) => !value && closeSheet()"
    >
      <textarea
        v-model="commentText"
        class="m-textarea"
        maxlength="5000"
        placeholder="补充说明、同步背景信息…"
        aria-label="评论内容"
      />
      <p class="sheet-counter">{{ commentText.length }}/5000</p>
      <p v-if="commentError" class="m-error" role="alert">{{ commentError }}</p>
      <template #footer>
        <MButton variant="plain" :disabled="commentSubmitting" @click="closeSheet">取消</MButton>
        <MButton
          variant="primary"
          :loading="commentSubmitting"
          :disabled="commentSubmitting || !commentText.trim()"
          @click="sendComment"
        >
          发送评论
        </MButton>
      </template>
    </MSheet>
  </div>
</template>

<style scoped>
.detail {
  min-height: 100dvh;
  background: var(--m-bg);
}

.detail-skeleton {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
}

.detail-error {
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

.detail-error strong {
  color: var(--m-danger-strong);
  font-size: 15px;
}

.detail-error p {
  max-width: 280px;
  color: var(--m-text-3);
  font-size: 12.5px;
  line-height: 1.6;
}

.detail-error__actions {
  display: flex;
  gap: 8px;
  margin-top: 6px;
}

.summary {
  position: relative;
  overflow: hidden;
  padding: 16px 16px 14px;
  border: 1px solid var(--m-border);
  border-radius: var(--m-radius-lg);
  background:
    radial-gradient(circle at 100% 0%, rgba(51, 92, 255, 0.09), transparent 52%),
    var(--m-surface);
  box-shadow: var(--m-shadow);
}

.summary--pending {
  border-color: rgba(51, 92, 255, 0.3);
}

.summary__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.summary__pill {
  padding: 2px 9px;
  border-radius: var(--m-radius-pill);
  background: var(--m-accent-soft);
  color: var(--m-accent-strong);
  font-size: 11px;
  font-weight: 600;
}

.summary__title {
  margin-top: 9px;
  color: var(--m-text);
  font-size: 20px;
  font-weight: 670;
  letter-spacing: -0.03em;
  line-height: 1.32;
  word-break: break-word;
}

.summary__meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 5px;
  color: var(--m-text-3);
  font-size: 12px;
  line-height: 1.5;
}

.summary__meta span {
  opacity: 0.65;
}

.summary__task {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  margin-top: 12px;
  padding: 10px 11px;
  border: 1px dashed rgba(51, 92, 255, 0.3);
  border-radius: var(--m-radius);
  background: var(--m-accent-soft);
}

.summary__node-dot {
  width: 8px;
  height: 8px;
  flex: none;
  margin-top: 5px;
  border-radius: 50%;
  background: var(--m-accent);
  box-shadow: 0 0 0 3px rgba(51, 92, 255, 0.14);
}

.summary__task-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 1px;
}

.summary__task-copy strong {
  color: var(--m-accent-strong);
  font-size: 13px;
  font-weight: 620;
}

.summary__task-copy span {
  color: var(--m-text-3);
  font-size: 11px;
  line-height: 1.5;
}

.summary__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 12px;
}

.summary__person {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--m-text-2);
  font-size: 12.5px;
}

.summary__time {
  color: var(--m-text-4);
  font-size: 11.5px;
}

.summary__grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
  margin: 13px 0 0;
  padding-top: 12px;
  border-top: 1px solid var(--m-border);
}

.summary__grid dt {
  color: var(--m-text-4);
  font-size: 10.5px;
}

.summary__grid dd {
  overflow: hidden;
  margin: 2px 0 0;
  color: var(--m-text-2);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.form-card,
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
  padding: 0 16px 14px;
}

.attachment-card__hint {
  margin: 0;
  color: var(--m-text-3, #8a8f99);
  font-size: 12px;
}

.attachment-card__error {
  margin: 8px 0 0;
  color: var(--m-danger, #d94848);
  font-size: 12px;
  line-height: 1.5;
}

.attachment-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.attachment-list__item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 0;
  border-bottom: 1px solid var(--m-border, rgba(0, 0, 0, 0.06));
}

.attachment-list__item:last-child {
  border-bottom: none;
}

.attachment-list__icon {
  display: grid;
  flex: none;
  width: 34px;
  height: 34px;
  place-items: center;
  border-radius: 9px;
  background: var(--m-accent-soft, rgba(51, 92, 255, 0.1));
  color: var(--m-accent, #335cff);
}

.attachment-list__meta {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  padding: 0;
  border: none;
  background: none;
  text-align: left;
}

.attachment-list__name {
  overflow: hidden;
  color: var(--m-text, #1f2329);
  font-size: 14px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.attachment-list__sub {
  color: var(--m-text-3, #8a8f99);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}

.attachment-list__remove {
  display: grid;
  flex: none;
  width: 32px;
  height: 32px;
  place-items: center;
  border: none;
  border-radius: 8px;
  background: none;
  color: var(--m-text-3, #8a8f99);
}

.timeline-card {
  overflow: hidden;
}

.section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 13px 14px 11px;
  border-bottom: 1px solid var(--m-border);
}

.section-head h2 {
  color: var(--m-text);
  font-size: 14.5px;
  font-weight: 640;
}

.section-head p {
  margin-top: 2px;
  color: var(--m-text-3);
  font-size: 11.5px;
}

.section-head__hint {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding-top: 2px;
  color: var(--m-text-4);
  font-size: 11px;
}

.section-head__link {
  min-height: 32px;
  flex: none;
  padding: 0 4px;
  color: var(--m-accent);
  font-size: 12.5px;
  font-weight: 550;
}

.form-card__body {
  padding: 16px 14px 6px;
}

.settled {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 14px;
  border: 1px solid var(--m-border);
  border-radius: var(--m-radius-lg);
  background: var(--m-surface);
}

.settled__icon {
  display: grid;
  width: 36px;
  height: 36px;
  flex: none;
  place-items: center;
  border-radius: 11px;
  background: var(--m-accent-soft);
  color: var(--m-accent);
}

.settled__icon--completed {
  background: var(--m-green-soft);
  color: var(--m-green);
}

.settled__icon--rejected {
  background: var(--m-danger-soft);
  color: var(--m-danger);
}

.settled strong {
  color: var(--m-text);
  font-size: 13px;
  font-weight: 620;
}

.settled p {
  margin-top: 2px;
  color: var(--m-text-3);
  font-size: 11.5px;
  line-height: 1.55;
}

.timeline {
  padding: 14px 14px 16px;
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
  top: 8px;
  bottom: 6px;
  left: 10px;
  width: 1px;
  background: var(--m-border);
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
  width: 21px;
  height: 21px;
  flex: none;
  align-items: center;
  justify-content: center;
  margin-top: 1px;
  border: 1px solid var(--m-border);
  border-radius: 50%;
  background: var(--m-surface);
  color: var(--m-text-3);
}

.timeline__item--green .timeline__dot {
  border-color: rgba(22, 132, 91, 0.2);
  background: var(--m-green-soft);
  color: var(--m-green);
}

.timeline__item--red .timeline__dot {
  border-color: rgba(217, 72, 72, 0.2);
  background: var(--m-danger-soft);
  color: var(--m-danger);
}

.timeline__item--blue .timeline__dot {
  border-color: rgba(51, 92, 255, 0.18);
  background: var(--m-accent-soft);
  color: var(--m-accent);
}

.timeline__item--violet .timeline__dot {
  border-color: #e7defa;
  background: var(--m-violet-soft);
  color: var(--m-violet);
}

.timeline__item--amber .timeline__dot {
  border-color: #f0dfbe;
  background: var(--m-amber-soft);
  color: var(--m-amber);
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
  color: var(--m-text);
  font-size: 12.5px;
  font-weight: 620;
}

.timeline__top time {
  flex: none;
  color: var(--m-text-4);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}

.timeline__summary {
  margin-top: 2px;
  color: var(--m-text-2);
  font-size: 12.5px;
  line-height: 1.55;
  word-break: break-word;
}

.timeline__actor {
  margin-top: 1px;
  color: var(--m-text-3);
  font-size: 11px;
}

.timeline__note {
  margin: 6px 0 0;
  padding: 7px 9px;
  border-left: 2px solid var(--m-border-strong);
  border-radius: 0 6px 6px 0;
  background: var(--m-surface-2);
  color: var(--m-text-2);
  font-size: 12px;
  line-height: 1.6;
  word-break: break-word;
}

.timeline__pending {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin-top: 15px;
  padding: 11px;
  border: 1px dashed rgba(51, 92, 255, 0.3);
  border-radius: var(--m-radius);
  background: var(--m-accent-soft);
}

.timeline__pending-dot {
  width: 8px;
  height: 8px;
  flex: none;
  margin-top: 5px;
  border-radius: 50%;
  background: var(--m-accent);
  box-shadow: 0 0 0 3px rgba(51, 92, 255, 0.13);
}

.timeline__pending p {
  color: var(--m-accent-strong);
  font-size: 12px;
  font-weight: 600;
}

.timeline__pending span {
  color: var(--m-text-3);
  font-size: 11px;
}

.timeline__empty {
  padding: 26px 14px;
  color: var(--m-text-3);
  font-size: 12.5px;
  text-align: center;
}

.detail-footnote {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 4px 0 2px;
  color: var(--m-text-4);
  font-size: 11px;
  text-align: center;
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
  align-items: center;
  gap: 9px;
  margin: 0 auto;
}

.actionbar__inner :deep(.m-btn--danger) {
  flex: 0 0 96px;
}

.actionbar__more {
  display: grid;
  width: 44px;
  height: 44px;
  flex: none;
  place-items: center;
  border-radius: var(--m-radius);
  background: var(--m-surface-2);
  color: var(--m-text-2);
}

.sheet-meta {
  margin-bottom: 14px;
  color: var(--m-text-3);
  font-size: 12.5px;
  line-height: 1.55;
}

.sheet-counter {
  margin-top: 5px;
  color: var(--m-text-4);
  font-size: 11px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.sheet-label {
  margin-top: 14px;
}

.people {
  display: flex;
  max-height: 240px;
  flex-direction: column;
  gap: 4px;
  margin-top: 9px;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
}

.people__empty {
  padding: 16px 8px;
  color: var(--m-text-3);
  font-size: 12.5px;
  text-align: center;
}

.person-row {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 10px;
  min-height: 54px;
  padding: 8px 10px;
  border: 1px solid transparent;
  border-radius: var(--m-radius);
  color: var(--m-text-2);
  text-align: left;
}

.person-row--active {
  border-color: rgba(51, 92, 255, 0.24);
  background: var(--m-accent-soft);
  color: var(--m-accent-strong);
}

.person-row__body {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 1px;
}

.person-row__body strong {
  font-size: 14px;
  font-weight: 600;
}

.person-row__body small {
  overflow: hidden;
  color: var(--m-text-3);
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.more-actions {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-bottom: 4px;
}

.more-row {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 12px;
  min-height: 58px;
  padding: 9px 6px;
  border-radius: var(--m-radius);
  text-align: left;
}

.more-row__icon {
  display: grid;
  width: 38px;
  height: 38px;
  flex: none;
  place-items: center;
  border-radius: 11px;
  background: var(--m-surface-2);
  color: var(--m-text-2);
}

.more-row--danger .more-row__icon {
  background: var(--m-danger-soft);
  color: var(--m-danger-strong);
}

.more-row__copy {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 1px;
}

.more-row__copy strong {
  color: var(--m-text);
  font-size: 14.5px;
  font-weight: 600;
}

.more-row--danger .more-row__copy strong {
  color: var(--m-danger-strong);
}

.more-row__copy small {
  color: var(--m-text-3);
  font-size: 11.5px;
  line-height: 1.45;
}

.more-row__chevron {
  color: var(--m-text-4);
}

.confirm-lead {
  margin-bottom: 14px;
  color: var(--m-text-3);
  font-size: 12.5px;
  line-height: 1.6;
}
</style>
