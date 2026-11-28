<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from "vue";
import {
  api,
  formatDateTime,
  type AdminMetrics,
  type AdminRole,
  type AdminTrigger,
  type NodeMetricRow,
  type AdminUser,
  type AuditEvent,
  type NotificationChannel,
  type OutboxDrainResult,
  type ProviderConfig,
  type ProviderMode,
  type RuntimeStats,
  type TimerDrainResult,
} from "@workflow/client";
import { isMock, session } from "../stores/session.ts";

type Tab = "overview" | "members" | "roles" | "providers" | "notifications" | "runtime" | "audit";

interface ProviderDraft {
  mode: ProviderMode;
  endpoint: string;
  failOpen: boolean;
}

const tab = ref<Tab>("overview");
const loading = ref(false);
const error = ref("");
const message = ref("");
const providers = ref<ProviderConfig[]>([]);
const channels = ref<NotificationChannel[]>([]);
const outbox = ref<RuntimeStats>({});
const triggers = ref<AdminTrigger[]>([]);
const triggerLoading = ref(false);
const triggerBusy = ref(false);
const nodeMetrics = ref<NodeMetricRow[]>([]);
const nodeMetricsLoading = ref(false);
const timers = ref<RuntimeStats>({});
const audit = ref<AuditEvent[]>([]);
const auditLoading = ref(false);
const auditError = ref("");
const metrics = ref<AdminMetrics | null>(null);
const auditAction = ref("");
const auditResource = ref("");
const auditFrom = ref("");
const auditTo = ref("");
const auditDays = ref(180);
const archiving = ref(false);
const drafts = reactive<Record<string, ProviderDraft>>({});
const testing = ref<string | null>(null);
const saving = ref<string | null>(null);

const users = ref<AdminUser[]>([]);
const roles = ref<AdminRole[]>([]);
const usersLoading = ref(false);
const rolesLoading = ref(false);
const memberSaving = ref(false);
const roleSaving = ref(false);

const memberForm = reactive({
  name: "",
  username: "",
  email: "",
  mobile: "",
  status: "active" as "active" | "disabled",
  roleCodes: [] as string[],
});
const memberRoleSearch = ref("");

const roleForm = reactive({
  code: "",
  name: "",
  description: "",
});

const channelForm = reactive({
  type: "webhook",
  name: "",
  endpoint: "",
  to: "",
  subject: "",
  events: "task-created,approved,rejected,completed",
  template: "{{instance.title}} · {{event}} · {{summary}}",
});
const creating = ref(false);

const canAdmin = computed(
  () =>
    !isMock &&
    Boolean(
      session.identity?.roles.some((role) => ["tenant_admin", "admin"].includes(role.code)),
    ),
);

const kindLabels: Record<string, string> = {
  user: "用户",
  role: "角色",
  orgUnit: "组织",
  dict: "字典",
};

async function loadAll(): Promise<void> {
  loading.value = true;
  error.value = "";
  try {
    const [overview, providerList, channelList, outboxStats, timerStats, userList, roleList] = await Promise.all([
      api.getAdminMetrics(),
      api.listProviders(),
      api.listNotificationChannels(),
      api.getOutboxStats(),
      api.getTimerStats(),
      api.listAdminUsers(),
      api.listAdminRoles(),
    ]);
    metrics.value = overview;
    providers.value = providerList;
    channels.value = channelList;
    outbox.value = outboxStats;
    timers.value = timerStats;
    users.value = userList;
    roles.value = roleList;
    for (const provider of providerList) {
      drafts[provider.kind] = {
        mode: provider.mode,
        endpoint: provider.http?.url ?? "",
        failOpen: provider.failOpen,
      };
    }
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "无法加载管理数据";
  } finally {
    loading.value = false;
  }
}

function flash(text: string): void {
  message.value = text;
  window.setTimeout(() => {
    if (message.value === text) message.value = "";
  }, 4000);
}

async function saveProvider(kind: string): Promise<void> {
  const draft = drafts[kind];
  const provider = providers.value.find((item) => item.kind === kind);
  if (!draft || !provider) return;
  if (draft.mode !== "local" && !draft.endpoint.trim()) {
    error.value = "HTTP/Hybrid 模式必须填写 endpoint";
    return;
  }
  saving.value = kind;
  error.value = "";
  try {
    await api.updateProvider(kind, {
      mode: draft.mode,
      cache: { ttlSeconds: 30 },
      timeoutMs: provider.timeoutMs,
      failOpen: draft.failOpen,
      ...(draft.mode === "local"
        ? {}
        : {
            http: {
              url: draft.endpoint.trim(),
              method: "GET",
              auth: { type: "none" },
              mapping: {
                id: "id",
                name: "name",
                email: "email",
                roles: "roles",
                orgUnits: "orgUnits",
              },
              circuitBreaker: provider.http?.circuitBreaker ?? {
                failureThreshold: 5,
                resetMs: 30000,
              },
            },
          }),
    });
    flash(`${kindLabels[kind] ?? kind} Provider 已保存`);
    await loadAll();
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "保存失败";
  } finally {
    saving.value = null;
  }
}

async function testProvider(kind: string): Promise<void> {
  testing.value = kind;
  error.value = "";
  try {
    const result = await api.testProvider(kind);
    if (result.ok) {
      flash(`${kindLabels[kind] ?? kind} 连接成功 · ${result.latencyMs}ms`);
    } else {
      error.value = `${kindLabels[kind] ?? kind} 连接失败：${result.issues.join("；") || "未知错误"}`;
    }
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "连接测试失败";
  } finally {
    testing.value = null;
  }
}

async function createChannel(): Promise<void> {
  if (!channelForm.name.trim() || !channelForm.endpoint.trim()) {
    error.value = "请填写渠道名称与 endpoint";
    return;
  }
  creating.value = true;
  error.value = "";
  try {
    await api.createNotificationChannel({
      type: channelForm.type,
      name: channelForm.name.trim(),
      endpoint: channelForm.endpoint.trim(),
      to: channelForm.type === "email" ? channelForm.to.trim() : null,
      subject: channelForm.type === "email" ? channelForm.subject.trim() || null : null,
      events: channelForm.events
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      template: channelForm.template.trim() || null,
      enabled: true,
    });
    channelForm.name = "";
    channelForm.endpoint = "";
    flash("通知渠道已创建");
    await loadAll();
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "创建渠道失败";
  } finally {
    creating.value = false;
  }
}

async function testChannel(channel: NotificationChannel): Promise<void> {
  testing.value = channel.id;
  error.value = "";
  try {
    const result = await api.testNotificationChannel(channel.id);
    if (result.ok) flash(`渠道 ${channel.name} 测试成功 · ${result.latencyMs}ms`);
    else error.value = `渠道 ${channel.name} 测试失败：${result.issues.join("；")}`;
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "渠道测试失败";
  } finally {
    testing.value = null;
  }
}

async function removeChannel(channel: NotificationChannel): Promise<void> {
  if (!window.confirm(`删除通知渠道 ${channel.name}？`)) return;
  try {
    await api.deleteNotificationChannel(channel.id);
    flash("通知渠道已删除");
    await loadAll();
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "删除失败";
  }
}

async function loadTriggers(): Promise<void> {
  if (triggerLoading.value) return;
  triggerLoading.value = true;
  try {
    triggers.value = (await api.listTriggers()).items;
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "触发器加载失败";
  } finally {
    triggerLoading.value = false;
  }
}

async function toggleTrigger(trigger: AdminTrigger): Promise<void> {
  if (triggerBusy.value) return;
  triggerBusy.value = true;
  try {
    await api.updateTrigger(trigger.id, { enabled: !trigger.enabled });
    flash(trigger.enabled ? "触发器已停用" : "触发器已启用");
    await loadTriggers();
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "触发器更新失败";
  } finally {
    triggerBusy.value = false;
  }
}

async function removeTrigger(trigger: AdminTrigger): Promise<void> {
  if (triggerBusy.value) return;
  if (!window.confirm(`删除触发器「${trigger.name}」？`)) return;
  triggerBusy.value = true;
  try {
    await api.deleteTrigger(trigger.id);
    flash("触发器已删除");
    await loadTriggers();
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "触发器删除失败";
  } finally {
    triggerBusy.value = false;
  }
}

async function loadNodeMetrics(): Promise<void> {
  if (nodeMetricsLoading.value) return;
  nodeMetricsLoading.value = true;
  try {
    nodeMetrics.value = (await api.getNodeMetrics()).items;
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "节点指标加载失败";
  } finally {
    nodeMetricsLoading.value = false;
  }
}

function formatTime(value: string): string {
  return formatDateTime(value);
}

function formatSeconds(value: number): string {
  if (value < 60) return `${value}s`;
  if (value < 3600) return `${Math.round(value / 60)}min`;
  if (value < 86400) return `${Math.round(value / 3600)}h`;
  return `${Math.round(value / 86400)}d`;
}

async function drainOutbox(): Promise<void> {
  try {
    const result: OutboxDrainResult = await api.drainOutbox();
    flash(`Outbox：处理 ${result.processed}，成功 ${result.sent}，失败 ${result.failed}`);
    outbox.value = await api.getOutboxStats();
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "Outbox drain 失败";
  }
}

function auditParams(limit: number, cursor?: string) {
  return {
    limit,
    ...(cursor ? { cursor } : {}),
    ...(auditAction.value.trim() ? { action: auditAction.value.trim() } : {}),
    ...(auditResource.value.trim() ? { resourceType: auditResource.value.trim() } : {}),
    ...(auditFrom.value
      ? { from: new Date(`${auditFrom.value}T00:00:00`).toISOString() }
      : {}),
    ...(auditTo.value
      ? { to: new Date(`${auditTo.value}T23:59:59.999`).toISOString() }
      : {}),
  };
}

async function loadAudit(): Promise<void> {
  auditLoading.value = true;
  auditError.value = "";
  try {
    audit.value = (await api.listAuditEvents(auditParams(50))).items;
  } catch (reason) {
    auditError.value = reason instanceof Error ? reason.message : "无法加载审计事件";
  } finally {
    auditLoading.value = false;
  }
}

function resetAuditFilters(): void {
  auditAction.value = "";
  auditResource.value = "";
  auditFrom.value = "";
  auditTo.value = "";
  void loadAudit();
}

async function archiveAudit(): Promise<void> {
  const days = Number(auditDays.value);
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    auditError.value = "归档天数必须在 1–3650 之间";
    return;
  }
  if (!window.confirm(`归档 ${days} 天前的审计事件？归档后不在当前列表展示。`)) return;
  archiving.value = true;
  auditError.value = "";
  try {
    const result = await api.archiveAuditEvents(days);
    flash(`已归档 ${result.archived} 条审计事件`);
    await loadAudit();
  } catch (reason) {
    auditError.value = reason instanceof Error ? reason.message : "归档失败";
  } finally {
    archiving.value = false;
  }
}

function saveFile(content: string, mime: string, filename: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function exportMetrics(format: "csv" | "json"): void {
  if (!metrics.value) return;
  const stamp = new Date().toISOString().slice(0, 10);
  if (format === "json") {
    saveFile(JSON.stringify(metrics.value, null, 2), "application/json;charset=utf-8", `metrics-${stamp}.json`);
    flash("已导出指标 JSON");
    return;
  }
  const rows: Array<[string, string, string | number]> = [
    ["instances", "total", metrics.value.instances.total],
    ["instances", "running", metrics.value.instances.running],
    ["instances", "completed", metrics.value.instances.completed],
    ["instances", "rejected", metrics.value.instances.rejected],
    ["tasks", "pending", metrics.value.tasks.pending],
    ["definitions", "total", metrics.value.definitions.total],
    ["definitions", "published", metrics.value.definitions.published],
    ["forms", "total", metrics.value.forms.total],
    ["forms", "published", metrics.value.forms.published],
    ["channels", "total", metrics.value.channels.total],
    ["channels", "enabled", metrics.value.channels.enabled],
    ...Object.entries(metrics.value.instances.byStatus).map(
      ([status, count]) => ["instances.status", status, count] as [string, string, number],
    ),
    ...Object.entries(metrics.value.outbox).map(
      ([status, count]) => ["outbox", status, count] as [string, string, number],
    ),
    ...Object.entries(metrics.value.timers).map(
      ([status, count]) => ["timers", status, count] as [string, string, number],
    ),
    ...metrics.value.series.flatMap((item): Array<[string, string, number]> => [
      ["series.started", item.date, item.started],
      ["series.completed", item.date, item.completed],
    ]),
  ];
  const csv = `\uFEFF${[["section", "key", "value"], ...rows]
    .map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(","))
    .join("\n")}`;
  saveFile(csv, "text/csv;charset=utf-8", `metrics-${stamp}.csv`);
  flash("已导出指标 CSV");
}

async function exportAudit(format: "csv" | "json"): Promise<void> {
  auditLoading.value = true;
  auditError.value = "";
  try {
    const items: AuditEvent[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const result = await api.listAuditEvents(auditParams(100, cursor));
      items.push(...result.items);
      cursor = result.nextCursor ?? undefined;
      if (!cursor) break;
    }
    let content: string;
    let mime: string;
    let extension: string;
    if (format === "json") {
      content = JSON.stringify(items, null, 2);
      mime = "application/json;charset=utf-8";
      extension = "json";
    } else {
      const header = ["id", "at", "action", "resourceType", "resourceId", "actor", "outcome", "ip"];
      const rows = items.map((event) => [
        event.id,
        event.at,
        event.action,
        event.resourceType,
        event.resourceId,
        event.actor?.name ?? "system",
        event.outcome,
        event.ip ?? "",
      ]);
      content = `\uFEFF${[header, ...rows]
        .map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(","))
        .join("\n")}`;
      mime = "text/csv;charset=utf-8";
      extension = "csv";
    }
    saveFile(
      content,
      mime,
      `audit-${new Date().toISOString().slice(0, 10)}.${extension}`,
    );
    flash(`已导出 ${items.length} 条审计事件`);
  } catch (reason) {
    auditError.value = reason instanceof Error ? reason.message : "导出失败";
  } finally {
    auditLoading.value = false;
  }
}

async function drainTimers(): Promise<void> {
  try {
    const result: TimerDrainResult = await api.drainTimers();
    flash(
      `Timers：处理 ${result.processed}，触发 ${result.fired}，重排 ${result.rescheduled}，失败 ${result.failed}`,
    );
    timers.value = await api.getTimerStats();
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "Timer drain 失败";
  }
}

function updatedAtLabel(value: string): string {
  return value.startsWith("1970-01-01") ? "未配置" : formatDateTime(value);
}

async function loadMembers(): Promise<void> {
  usersLoading.value = true;
  error.value = "";
  try {
    const [userList, roleList] = await Promise.all([api.listAdminUsers(), api.listAdminRoles()]);
    users.value = userList;
    roles.value = roleList;
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "无法加载人员与角色";
  } finally {
    usersLoading.value = false;
  }
}

function resetMemberForm(): void {
  memberForm.name = "";
  memberForm.username = "";
  memberForm.email = "";
  memberForm.mobile = "";
  memberForm.status = "active";
  memberForm.roleCodes = [];
}

async function createMember(): Promise<void> {
  if (!memberForm.name.trim()) {
    error.value = "请填写姓名";
    return;
  }
  memberSaving.value = true;
  error.value = "";
  try {
    await api.createAdminUser({
      name: memberForm.name.trim(),
      username: memberForm.username.trim() || undefined,
      email: memberForm.email.trim() || undefined,
      mobile: memberForm.mobile.trim() || undefined,
      status: memberForm.status,
      roleCodes: memberForm.roleCodes,
    });
    flash("人员已创建");
    resetMemberForm();
    await loadMembers();
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "创建人员失败";
  } finally {
    memberSaving.value = false;
  }
}

async function toggleUserStatus(user: AdminUser): Promise<void> {
  memberSaving.value = true;
  error.value = "";
  try {
    await api.updateAdminUser(user.id, { status: user.status === "active" ? "disabled" : "active" });
    flash(`已${user.status === "active" ? "停用" : "启用"} ${user.name}`);
    await loadMembers();
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "更新人员失败";
  } finally {
    memberSaving.value = false;
  }
}

async function removeUser(user: AdminUser): Promise<void> {
  if (!window.confirm(`删除人员 ${user.name}？`)) return;
  try {
    await api.deleteAdminUser(user.id);
    flash("人员已删除");
    await loadMembers();
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "删除失败";
  }
}

async function assignRoles(user: AdminUser, roleCodes: string[]): Promise<void> {
  try {
    await api.assignUserRoles(user.id, roleCodes);
    flash(`已更新 ${user.name} 的角色`);
    await loadMembers();
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "分配角色失败";
  }
}

async function createRole(): Promise<void> {
  if (!roleForm.code.trim() || !roleForm.name.trim()) {
    error.value = "请填写角色编码与名称";
    return;
  }
  roleSaving.value = true;
  error.value = "";
  try {
    await api.createAdminRole({
      code: roleForm.code.trim(),
      name: roleForm.name.trim(),
      description: roleForm.description.trim() || undefined,
    });
    flash("角色已创建");
    roleForm.code = "";
    roleForm.name = "";
    roleForm.description = "";
    await loadMembers();
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "创建角色失败";
  } finally {
    roleSaving.value = false;
  }
}

async function removeRole(role: AdminRole): Promise<void> {
  if (role.isBuiltin) {
    error.value = "系统内置角色不可删除";
    return;
  }
  if (!window.confirm(`删除角色 ${role.name}？`)) return;
  try {
    await api.deleteAdminRole(role.id);
    flash("角色已删除");
    await loadMembers();
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "删除失败";
  }
}

const seriesMax = computed(() =>
  Math.max(1, ...(metrics.value?.series ?? []).map((item) => Math.max(item.started, item.completed))),
);

const statusEntries = computed(() =>
  Object.entries(metrics.value?.instances.byStatus ?? {}).sort((left, right) => right[1] - left[1]),
);

function statEntries(stats: RuntimeStats): Array<[string, number]> {
  return Object.entries(stats).sort((left, right) => left[0].localeCompare(right[0]));
}

watch(tab, (next) => {
  if (next === "runtime") {
    if (triggers.value.length === 0 && !triggerLoading.value) void loadTriggers();
    if (nodeMetrics.value.length === 0 && !nodeMetricsLoading.value) void loadNodeMetrics();
  }
});

onMounted(() => {
  if (canAdmin.value) void loadAll();
});
</script>

<template>
  <section class="admin">
    <header class="admin__head">
      <div>
        <p class="admin__eyebrow">Admin lite</p>
        <h1>管理控制台</h1>
        <p>Provider、通知渠道与运行时队列；所有修改由 workflow-server 校验并写审计。</p>
      </div>
      <button type="button" class="btn btn--ghost" :disabled="loading" @click="loadAll">
        {{ loading ? "刷新中…" : "刷新" }}
      </button>
    </header>

    <div v-if="!canAdmin" class="admin__notice">
      当前身份没有管理角色（tenant_admin/admin），无法加载管理数据。
    </div>

    <template v-else>
      <nav class="admin__tabs" aria-label="管理分区">
        <button type="button" :class="{ active: tab === 'overview' }" @click="tab = 'overview'">概览</button>
        <button type="button" :class="{ active: tab === 'members' }" @click="tab = 'members'; loadMembers()">人员</button>
        <button type="button" :class="{ active: tab === 'roles' }" @click="tab = 'roles'; loadMembers()">角色</button>
        <button type="button" :class="{ active: tab === 'providers' }" @click="tab = 'providers'">Provider</button>
        <button type="button" :class="{ active: tab === 'notifications' }" @click="tab = 'notifications'">通知渠道</button>
        <button type="button" :class="{ active: tab === 'runtime' }" @click="tab = 'runtime'">运行时</button>
        <button type="button" :class="{ active: tab === 'audit' }" @click="tab = 'audit'; loadAudit()">审计</button>
      </nav>

      <p v-if="error" class="admin__error" data-testid="admin-error">{{ error }}</p>
      <p v-if="message" class="admin__message" data-testid="admin-message">{{ message }}</p>

      <div v-if="tab === 'overview'" class="admin__stack" data-testid="admin-overview">
        <div v-if="!metrics" class="hint">正在加载指标…</div>
        <template v-else>
          <div class="overview-actions">
            <button type="button" class="btn btn--sm" @click="exportMetrics('csv')">导出指标 CSV</button>
            <button type="button" class="btn btn--sm" @click="exportMetrics('json')">导出指标 JSON</button>
          </div>
          <div class="metric-grid">
            <article class="panel metric-card">
              <span>实例总数</span><strong>{{ metrics.instances.total }}</strong>
              <small>运行 {{ metrics.instances.running }} · 完成 {{ metrics.instances.completed }}</small>
            </article>
            <article class="panel metric-card">
              <span>待办任务</span><strong>{{ metrics.tasks.pending }}</strong>
              <small>当前 pending</small>
            </article>
            <article class="panel metric-card">
              <span>已发布定义</span><strong>{{ metrics.definitions.published }}</strong>
              <small>共 {{ metrics.definitions.total }} 个定义</small>
            </article>
            <article class="panel metric-card">
              <span>通知渠道</span><strong>{{ metrics.channels.enabled }}</strong>
              <small>共 {{ metrics.channels.total }} 个渠道</small>
            </article>
          </div>

          <div class="metric-columns">
            <article class="panel">
              <h2 class="panel__title">实例状态</h2>
              <div class="status-bars">
                <div v-for="[status, count] in statusEntries" :key="status" class="status-bar">
                  <span>{{ status }}</span>
                  <div><i :style="{ width: `${Math.max(4, (count / Math.max(1, metrics.instances.total)) * 100)}%` }" /></div>
                  <strong>{{ count }}</strong>
                </div>
              </div>
            </article>
            <article class="panel">
              <h2 class="panel__title">近 14 天</h2>
              <div class="spark">
                <div v-for="day in metrics.series" :key="day.date" class="spark__day" :title="`${day.date} 发起 ${day.started} / 完成 ${day.completed}`">
                  <div class="spark__bars">
                    <i class="spark__started" :style="{ height: `${(day.started / seriesMax) * 100}%` }" />
                    <i class="spark__completed" :style="{ height: `${(day.completed / seriesMax) * 100}%` }" />
                  </div>
                  <span>{{ day.date.slice(5) }}</span>
                </div>
              </div>
              <div class="spark-legend"><span class="is-started">发起</span><span class="is-completed">完成</span></div>
            </article>
          </div>

          <div class="metric-columns">
            <article class="panel">
              <h2 class="panel__title">Outbox</h2>
              <div class="stat-row">
                <span v-for="[status, count] in statEntries(metrics.outbox)" :key="status" class="stat"><strong>{{ count }}</strong><small>{{ status }}</small></span>
                <span v-if="Object.keys(metrics.outbox).length === 0" class="hint">暂无数据</span>
              </div>
            </article>
            <article class="panel">
              <h2 class="panel__title">Timers</h2>
              <div class="stat-row">
                <span v-for="[status, count] in statEntries(metrics.timers)" :key="status" class="stat"><strong>{{ count }}</strong><small>{{ status }}</small></span>
                <span v-if="Object.keys(metrics.timers).length === 0" class="hint">暂无数据</span>
              </div>
            </article>
          </div>
        </template>
      </div>

      <div v-else-if="tab === 'members'" class="admin__stack" data-testid="admin-members">
        <article class="panel">
          <h2 class="panel__title">新建人员</h2>
          <div class="admin-grid">
            <label class="field">
              <span>姓名 *</span>
              <input v-model="memberForm.name" class="input" placeholder="张三" />
            </label>
            <label class="field">
              <span>登录名</span>
              <input v-model="memberForm.username" class="input" placeholder="zhangsan" />
            </label>
            <label class="field">
              <span>邮箱</span>
              <input v-model="memberForm.email" class="input" type="email" placeholder="name@example.com" />
            </label>
            <label class="field">
              <span>手机</span>
              <input v-model="memberForm.mobile" class="input" placeholder="13800000000" />
            </label>
            <label class="field">
              <span>状态</span>
              <select v-model="memberForm.status" class="select">
                <option value="active">启用</option>
                <option value="disabled">停用</option>
              </select>
            </label>
            <label class="field admin-grid__wide">
              <span>角色</span>
              <div class="role-chips">
                <label
                  v-for="role in roles.filter((r) => r.code !== 'tenant_admin')"
                  :key="role.id"
                  class="role-chip"
                  :class="{ 'role-chip--on': memberForm.roleCodes.includes(role.code) }"
                >
                  <input
                    type="checkbox"
                    :value="role.code"
                    v-model="memberForm.roleCodes"
                  />
                  <span>{{ role.name }}</span>
                  <small v-if="role.isBuiltin">系统</small>
                </label>
              </div>
            </label>
          </div>
          <div class="admin-card__foot">
            <span class="hint">创建后可在下方列表中调整角色与状态。</span>
            <button type="button" class="btn btn--sm btn--primary" :disabled="memberSaving" @click="createMember">
              {{ memberSaving ? "创建中…" : "创建人员" }}
            </button>
          </div>
        </article>

        <article class="panel">
          <h2 class="panel__title">人员列表</h2>
          <p v-if="usersLoading && users.length === 0" class="hint">正在加载…</p>
          <p v-else-if="users.length === 0" class="hint">暂无人员。</p>
          <div v-else class="member-table">
            <div class="member-row member-row--head">
              <span>姓名</span><span>登录名</span><span>邮箱</span><span>角色</span><span>状态</span><span></span>
            </div>
            <div v-for="user in users" :key="user.id" class="member-row">
              <span class="member-name">{{ user.name }}</span>
              <span>{{ user.username ?? "—" }}</span>
              <span>{{ user.email ?? "—" }}</span>
              <span class="member-roles">
                <select
                  class="select select--sm"
                  multiple
                  :value="(user.roles ?? []).map((r) => r.code)"
                  @change="assignRoles(user, Array.from(($event.target as HTMLSelectElement).selectedOptions).map((o) => o.value))"
                >
                  <option v-for="role in roles" :key="role.id" :value="role.code">{{ role.name }}</option>
                </select>
              </span>
              <span>
                <span class="badge" :class="user.status === 'active' ? 'badge--ok' : 'badge--muted'">
                  {{ user.status === "active" ? "启用" : "停用" }}
                </span>
              </span>
              <span class="member-actions">
                <button type="button" class="btn btn--sm btn--ghost" @click="toggleUserStatus(user)">
                  {{ user.status === "active" ? "停用" : "启用" }}
                </button>
                <button type="button" class="btn btn--sm btn--ghost" @click="removeUser(user)">删除</button>
              </span>
            </div>
          </div>
        </article>
      </div>

      <div v-else-if="tab === 'roles'" class="admin__stack" data-testid="admin-roles">
        <article class="panel">
          <h2 class="panel__title">新建角色</h2>
          <div class="admin-grid">
            <label class="field">
              <span>编码 *</span>
              <input v-model="roleForm.code" class="input" placeholder="finance" />
            </label>
            <label class="field">
              <span>名称 *</span>
              <input v-model="roleForm.name" class="input" placeholder="财务" />
            </label>
            <label class="field admin-grid__wide">
              <span>描述</span>
              <input v-model="roleForm.description" class="input" placeholder="负责财务审批" />
            </label>
          </div>
          <div class="admin-card__foot">
            <span class="hint">编码创建后不可修改；系统内置角色无法编辑或删除。</span>
            <button type="button" class="btn btn--sm btn--primary" :disabled="roleSaving" @click="createRole">
              {{ roleSaving ? "创建中…" : "创建角色" }}
            </button>
          </div>
        </article>

        <article class="panel">
          <h2 class="panel__title">角色列表</h2>
          <p v-if="rolesLoading && roles.length === 0" class="hint">正在加载…</p>
          <p v-else-if="roles.length === 0" class="hint">暂无角色。</p>
          <div v-else class="role-list">
            <div v-for="role in roles" :key="role.id" class="role-card">
              <div>
                <strong>{{ role.name }}</strong>
                <code>{{ role.code }}</code>
              </div>
              <span class="badge" :class="role.isBuiltin ? 'badge--muted' : 'badge--ok'">
                {{ role.isBuiltin ? "系统内置" : "业务角色" }}
              </span>
              <small v-if="role.description">{{ role.description }}</small>
              <button
                type="button"
                class="btn btn--sm btn--ghost"
                :disabled="role.isBuiltin"
                @click="removeRole(role)"
              >
                删除
              </button>
            </div>
          </div>
        </article>
      </div>

      <div v-else-if="tab === 'providers'" class="admin__stack" data-testid="admin-providers">
        <article v-for="provider in providers" :key="provider.kind" class="panel admin-card">
          <header class="admin-card__head">
            <div>
              <h2>{{ kindLabels[provider.kind] ?? provider.kind }}</h2>
              <code>{{ provider.kind }}</code>
            </div>
            <span class="badge">{{ provider.mode }}</span>
          </header>
          <div class="admin-grid">
            <label class="field">
              <span>模式</span>
              <select v-model="drafts[provider.kind].mode" class="select">
                <option value="local">本地库</option>
                <option value="http">HTTP</option>
                <option value="hybrid">混合</option>
              </select>
            </label>
            <label class="field">
              <span>Endpoint</span>
              <input
                v-model="drafts[provider.kind].endpoint"
                class="input"
                :disabled="drafts[provider.kind].mode === 'local'"
                placeholder="https://directory.example.com"
              />
            </label>
            <label class="check">
              <input v-model="drafts[provider.kind].failOpen" type="checkbox" />
              失败时回退本地
            </label>
          </div>
          <footer class="admin-card__foot">
            <span class="hint">更新于 {{ updatedAtLabel(provider.updatedAt) }}</span>
            <button type="button" class="btn btn--sm" :disabled="testing === provider.kind" @click="testProvider(provider.kind)">
              {{ testing === provider.kind ? "测试中…" : "测试连接" }}
            </button>
            <button type="button" class="btn btn--sm btn--primary" :disabled="saving === provider.kind" @click="saveProvider(provider.kind)">
              {{ saving === provider.kind ? "保存中…" : "保存" }}
            </button>
          </footer>
        </article>
      </div>

      <div v-else-if="tab === 'notifications'" class="admin__stack" data-testid="admin-notifications">
        <article class="panel">
          <h2 class="panel__title">新建 Webhook 渠道</h2>
          <div class="admin-grid">
            <label class="field">
              <span>类型</span>
              <select v-model="channelForm.type" class="select">
                <option value="webhook">Webhook</option>
                <option value="feishu">飞书</option>
                <option value="wecom">企业微信</option>
                <option value="dingtalk">钉钉</option>
                <option value="email">Email Gateway</option>
              </select>
            </label>
            <label class="field">
              <span>名称</span>
              <input v-model="channelForm.name" class="input" placeholder="审批通知" />
            </label>
            <label class="field admin-grid__wide">
              <span>Endpoint</span>
              <input v-model="channelForm.endpoint" class="input" placeholder="https://example.com/hook" />
            </label>
            <template v-if="channelForm.type === 'email'">
              <label class="field">
                <span>收件人</span>
                <input v-model="channelForm.to" class="input" placeholder="ops@example.com" />
              </label>
              <label class="field">
                <span>邮件主题</span>
                <input v-model="channelForm.subject" class="input" placeholder="Workflow 通知" />
              </label>
            </template>
            <label class="field">
              <span>事件（逗号分隔，* 为全部）</span>
              <input v-model="channelForm.events" class="input" />
            </label>
            <label class="field admin-grid__wide">
              <span>模板（可选）</span>
              <input v-model="channelForm.template" class="input" />
            </label>
          </div>
          <div class="admin-card__foot">
            <span class="hint" v-pre>变量：{{instance.title}}、{{event}}、{{summary}}</span>
            <button type="button" class="btn btn--sm btn--primary" :disabled="creating" @click="createChannel">
              {{ creating ? "创建中…" : "创建渠道" }}
            </button>
          </div>
        </article>

        <article v-for="channel in channels" :key="channel.id" class="panel admin-card">
          <header class="admin-card__head">
            <div>
              <h2>{{ channel.name }}</h2>
              <code>{{ channel.type }} · {{ channel.endpoint }}</code>
            </div>
            <span class="badge">{{ channel.enabled ? "启用" : "停用" }}</span>
          </header>
          <p class="hint">事件：{{ channel.events.join(", ") }} · 模板：{{ channel.template || "默认 JSON" }}</p>
          <p v-if="channel.lastError" class="admin__error">{{ channel.lastError }}</p>
          <footer class="admin-card__foot">
            <span class="hint">更新于 {{ formatDateTime(channel.updatedAt) }}</span>
            <button type="button" class="btn btn--sm" :disabled="testing === channel.id" @click="testChannel(channel)">
              {{ testing === channel.id ? "测试中…" : "测试" }}
            </button>
            <button type="button" class="btn btn--sm btn--ghost" @click="removeChannel(channel)">删除</button>
          </footer>
        </article>
        <p v-if="channels.length === 0" class="admin__notice">还没有通知渠道。</p>
      </div>

      <div v-else-if="tab === 'runtime'" class="admin__runtime" data-testid="admin-runtime">
        <article class="panel">
          <h2 class="panel__title">触发器</h2>
          <div class="admin-card__head">
            <p class="hint">定时 / Webhook 触发器；启用中的 schedule 触发器由 worker 周期点火。</p>
            <button type="button" class="btn btn--sm" :disabled="triggerLoading" @click="loadTriggers">
              {{ triggerLoading ? "加载中…" : "刷新" }}
            </button>
          </div>
          <table v-if="triggers.length" class="table">
            <thead>
              <tr><th>名称</th><th>类型</th><th>流程</th><th>状态</th><th>最近点火</th><th>最近错误</th><th></th></tr>
            </thead>
            <tbody>
              <tr v-for="trigger in triggers" :key="trigger.id">
                <td>{{ trigger.name }}</td>
                <td>{{ trigger.kind === "schedule" ? `定时 ${trigger.intervalSeconds ?? "—"}s` : `Webhook ${trigger.code ?? ""}` }}</td>
                <td>{{ trigger.definitionKey }}</td>
                <td>
                  <span :class="trigger.enabled ? 'pill pill--ok' : 'pill'">
                    {{ trigger.enabled ? "启用" : "停用" }}
                  </span>
                </td>
                <td>{{ trigger.lastFiredAt ? formatTime(trigger.lastFiredAt) : "—" }}</td>
                <td class="mono">{{ trigger.lastError ?? "—" }}</td>
                <td>
                  <button
                    type="button"
                    class="btn btn--sm"
                    :disabled="triggerBusy"
                    @click="toggleTrigger(trigger)"
                  >
                    {{ trigger.enabled ? "停用" : "启用" }}
                  </button>
                  <button
                    type="button"
                    class="btn btn--sm btn--danger"
                    :disabled="triggerBusy"
                    @click="removeTrigger(trigger)"
                  >
                    删除
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          <p v-else class="hint">暂无触发器。</p>
        </article>
        <article class="panel">
          <h2 class="panel__title">节点耗时指标</h2>
          <div class="admin-card__head">
            <p class="hint">按定义聚合：待办 / 逾期（dueAt） / 已办与平均、最大停留秒数。</p>
            <button type="button" class="btn btn--sm" :disabled="nodeMetricsLoading" @click="loadNodeMetrics">
              {{ nodeMetricsLoading ? "加载中…" : "刷新" }}
            </button>
          </div>
          <table v-if="nodeMetrics.length" class="table">
            <thead>
              <tr><th>节点</th><th>待办</th><th>逾期</th><th>已办</th><th>平均停留</th><th>最大停留</th></tr>
            </thead>
            <tbody>
              <tr v-for="row in nodeMetrics" :key="row.nodeId">
                <td>{{ row.nodeName }}</td>
                <td>{{ row.pending }}</td>
                <td :class="{ 'mono': true }">{{ row.overdue }}</td>
                <td>{{ row.acted }}</td>
                <td>{{ formatSeconds(row.avgSeconds) }}</td>
                <td>{{ formatSeconds(row.maxSeconds) }}</td>
              </tr>
            </tbody>
          </table>
          <p v-else class="hint">暂无数据。</p>
        </article>
        <article class="panel">
          <h2 class="panel__title">Outbox</h2>
          <div class="stat-row">
            <span v-for="[status, count] in statEntries(outbox)" :key="status" class="stat">
              <strong>{{ count }}</strong><small>{{ status }}</small>
            </span>
            <span v-if="Object.keys(outbox).length === 0" class="hint">暂无数据</span>
          </div>
          <button type="button" class="btn btn--sm" @click="drainOutbox">手动 drain</button>
        </article>
        <article class="panel">
          <h2 class="panel__title">Timers</h2>
          <div class="stat-row">
            <span v-for="[status, count] in statEntries(timers)" :key="status" class="stat">
              <strong>{{ count }}</strong><small>{{ status }}</small>
            </span>
            <span v-if="Object.keys(timers).length === 0" class="hint">暂无数据</span>
          </div>
          <button type="button" class="btn btn--sm" @click="drainTimers">手动 drain</button>
        </article>
      </div>

      <div v-else class="panel" data-testid="admin-audit">
        <div class="admin-card__head">
          <div>
            <h2>审计事件</h2>
            <p class="hint">最近 50 条，追加写，不随流程删除。</p>
          </div>
          <button type="button" class="btn btn--sm" :disabled="auditLoading" @click="loadAudit">
            {{ auditLoading ? "加载中…" : "刷新" }}
          </button>
        </div>
        <div class="audit-filters">
          <input v-model="auditAction" class="input" placeholder="action，如 instance.task.approve" />
          <input v-model="auditResource" class="input" placeholder="resourceType，如 workflow_instance" />
          <label>从 <input v-model="auditFrom" class="input" type="date" /></label>
          <label>到 <input v-model="auditTo" class="input" type="date" /></label>
          <button type="button" class="btn btn--sm" @click="loadAudit">查询</button>
          <button type="button" class="btn btn--sm btn--ghost" @click="resetAuditFilters">重置</button>
          <button type="button" class="btn btn--sm" :disabled="auditLoading" @click="exportAudit('csv')">导出 CSV</button>
          <button type="button" class="btn btn--sm" :disabled="auditLoading" @click="exportAudit('json')">导出 JSON</button>
          <label>归档 <input v-model.number="auditDays" class="input audit-days" type="number" min="1" max="3650" /> 天前</label>
          <button type="button" class="btn btn--sm btn--ghost" :disabled="archiving" @click="archiveAudit">
            {{ archiving ? "归档中…" : "归档" }}
          </button>
        </div>
        <p v-if="auditError" class="admin__error">{{ auditError }}</p>
        <p v-else-if="auditLoading && audit.length === 0" class="hint">正在加载…</p>
        <p v-else-if="audit.length === 0" class="hint">暂无审计事件。</p>
        <div v-else class="audit-list">
          <div v-for="event in audit" :key="event.id" class="audit-row">
            <span :class="['audit-outcome', `audit-outcome--${event.outcome}`]">{{ event.outcome }}</span>
            <div class="audit-copy">
              <strong>{{ event.action }}</strong>
              <span>{{ event.resourceType }} · {{ event.resourceId }}</span>
            </div>
            <div class="audit-meta">
              <span>{{ event.actor?.name ?? "系统" }}</span>
              <time>{{ formatDateTime(event.at) }}</time>
            </div>
          </div>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.admin { display: flex; max-width: 980px; flex-direction: column; gap: 16px; }
.panel { padding: 18px; border: 1px solid var(--wf-line); border-radius: var(--wf-radius-lg); background: var(--wf-surface); }
.panel__title { margin-bottom: 12px; font-size: 14px; font-weight: 620; }
.admin__eyebrow { color: var(--wf-text-4); font-size: 11px; font-weight: 600; letter-spacing: .12em; text-transform: uppercase; }
.admin__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.admin__head h1 { margin-top: 4px; font-size: 24px; font-weight: 650; letter-spacing: -.02em; }
.admin__head p { margin-top: 6px; color: var(--wf-text-3); font-size: 13px; }
.admin__tabs { display: flex; gap: 4px; padding: 4px; background: var(--wf-surface); border: 1px solid var(--wf-line); border-radius: 9px; align-self: flex-start; }
.admin__tabs button { padding: 7px 14px; border: 0; border-radius: 6px; background: transparent; color: var(--wf-text-3); font-size: 12px; cursor: pointer; }
.admin__tabs button.active { background: var(--wf-accent-soft); color: var(--wf-accent-strong); font-weight: 600; }
.admin__stack { display: flex; flex-direction: column; gap: 12px; }
.overview-actions { display: flex; justify-content: flex-end; gap: 8px; }
.metric-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.metric-card { display: flex; flex-direction: column; gap: 3px; }
.metric-card > span { color: var(--wf-text-3); font-size: 11px; }
.metric-card strong { font-size: 26px; line-height: 1.15; }
.metric-card small { color: var(--wf-text-3); font-size: 10px; }
.metric-columns { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.status-bars { display: flex; flex-direction: column; gap: 8px; }
.status-bar { display: grid; grid-template-columns: 90px minmax(0, 1fr) 34px; align-items: center; gap: 8px; font-size: 11px; }
.status-bar > div { height: 7px; overflow: hidden; background: var(--wf-bg); border: 1px solid var(--wf-line-soft); border-radius: 999px; }
.status-bar i { display: block; height: 100%; background: #3370ff; border-radius: 999px; }
.status-bar strong { text-align: right; }
.spark { display: flex; height: 100px; align-items: flex-end; gap: 4px; padding-top: 8px; }
.spark__day { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 3px; align-items: center; }
.spark__bars { display: flex; width: 100%; height: 78px; align-items: flex-end; justify-content: center; gap: 2px; }
.spark__bars i { display: block; width: 40%; min-height: 1px; border-radius: 2px 2px 0 0; }
.spark__started { background: #3370ff; }
.spark__completed { background: #3bb273; }
.spark__day span { color: var(--wf-text-3); font-size: 8px; white-space: nowrap; }
.spark-legend { display: flex; gap: 12px; margin-top: 6px; font-size: 10px; color: var(--wf-text-3); }
.spark-legend .is-started::before, .spark-legend .is-completed::before { content: ""; display: inline-block; width: 7px; height: 7px; margin-right: 4px; border-radius: 2px; background: #3370ff; }
.spark-legend .is-completed::before { background: #3bb273; }
@media (max-width: 900px) {
  .metric-grid { grid-template-columns: 1fr 1fr; }
  .metric-columns { grid-template-columns: 1fr; }
}
.admin-card { display: flex; flex-direction: column; gap: 12px; }
.admin-card__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.admin-card__head h2 { font-size: 14px; }
.admin-card__head code { color: var(--wf-text-3); font-size: 11px; }
.admin-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; align-items: start; }
.admin-grid .field { display: flex; flex-direction: column; gap: 6px; }
.admin-grid .field span { color: var(--wf-text-3); font-size: 11px; }
.admin-grid .field input,
.admin-grid .field select { width: 100%; box-sizing: border-box; }
.admin-grid__wide { grid-column: 1 / -1; }
.admin-grid .check { grid-column: 1 / -1; }
.admin-card__foot { display: flex; align-items: center; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
.admin-card__foot .hint { margin-right: auto; }
.admin__notice { padding: 18px; color: var(--wf-text-3); background: var(--wf-surface); border: 1px dashed var(--wf-line-strong); border-radius: 10px; font-size: 12px; }
.admin__error { padding: 10px 12px; color: var(--wf-danger); background: var(--wf-danger-soft); border-radius: 8px; font-size: 12px; }
.admin__message { padding: 10px 12px; color: var(--wf-accent-strong); background: var(--wf-accent-soft); border-radius: 8px; font-size: 12px; }
.admin__runtime { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.admin__runtime .panel { display: flex; flex-direction: column; gap: 14px; }
.stat-row { display: flex; flex-wrap: wrap; gap: 10px; }
.audit-days { width: 64px; }
.audit-filters { display: grid; grid-template-columns: 1.2fr 1.2fr auto auto auto auto auto auto auto auto; gap: 8px; align-items: center; margin-top: 10px; }
.audit-filters label { display: flex; align-items: center; gap: 4px; color: var(--wf-text-3); font-size: 11px; white-space: nowrap; }
.audit-list { display: flex; flex-direction: column; margin-top: 10px; }
.audit-row { display: flex; align-items: flex-start; gap: 10px; padding: 10px 4px; border-top: 1px solid var(--wf-line-soft); }
.audit-outcome { flex: none; padding: 2px 6px; border-radius: 4px; font-size: 9px; font-weight: 700; text-transform: uppercase; }
.audit-outcome--success { color: #197a3d; background: #eefaf1; }
.audit-outcome--failure { color: #b42318; background: #fff0f0; }
.audit-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 2px; }
.audit-copy strong { font-size: 12px; }
.audit-copy span { overflow: hidden; color: var(--wf-text-3); font-family: ui-monospace, monospace; font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.audit-meta { display: flex; flex: none; flex-direction: column; align-items: flex-end; gap: 2px; color: var(--wf-text-3); font-size: 10px; }
.stat { display: flex; min-width: 74px; flex-direction: column; padding: 9px 12px; background: var(--wf-bg); border-radius: 8px; }
.stat strong { font-size: 19px; }
.stat small { color: var(--wf-text-3); font-size: 10px; }
@media (max-width: 760px) {
  .admin-grid { grid-template-columns: 1fr; }
  .admin__runtime { grid-template-columns: 1fr; }
  .admin__head { flex-direction: column; }
}
.role-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.role-chip { display: inline-flex; align-items: center; gap: 5px; padding: 5px 9px; border: 1px solid var(--wf-line); border-radius: 999px; font-size: 11px; cursor: pointer; }
.role-chip input { margin: 0; }
.role-chip small { color: var(--wf-text-3); }
.role-chip--on { background: var(--wf-accent-soft); border-color: var(--wf-accent-strong); color: var(--wf-accent-strong); }
.member-table { display: flex; flex-direction: column; }
.member-row { display: grid; grid-template-columns: 1.2fr 1fr 1.4fr 1.6fr 70px auto; gap: 10px; align-items: center; padding: 10px 4px; border-top: 1px solid var(--wf-line-soft); font-size: 12px; }
.member-row--head { color: var(--wf-text-3); font-size: 10px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; border-top: 0; }
.member-name { font-weight: 600; }
.member-roles select { min-height: 64px; }
.member-actions { display: flex; gap: 6px; }
.select--sm { width: 100%; min-height: 56px; }
.badge--ok { color: #197a3d; background: #eefaf1; }
.badge--muted { color: var(--wf-text-3); background: var(--wf-bg); }
.role-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
.role-card { display: grid; grid-template-columns: 1fr auto; gap: 4px 10px; padding: 12px; border: 1px solid var(--wf-line); border-radius: 8px; align-items: start; }
.role-card strong { font-size: 13px; }
.role-card code { display: block; color: var(--wf-text-3); font-size: 10px; }
.role-card small { grid-column: 1 / -1; color: var(--wf-text-3); font-size: 11px; }
.role-card button { grid-column: 2; justify-self: end; }
</style>
