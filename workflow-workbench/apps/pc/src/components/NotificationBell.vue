<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import AppIcon from "./AppIcon.vue";
import { api, formatRelative, type NotificationItem } from "@workflow/client";
import { session } from "../stores/session.ts";

const router = useRouter();
const open = ref(false);
const loading = ref(false);
const error = ref("");
const items = ref<NotificationItem[]>([]);
const unread = ref(0);
let timer: ReturnType<typeof setInterval> | null = null;

const countLabel = computed(() => (unread.value > 99 ? "99+" : String(unread.value)));

async function refresh(): Promise<void> {
  if (!session.identity) return;
  loading.value = true;
  error.value = "";
  try {
    const page = await api.listNotifications();
    items.value = page.items;
    unread.value = page.unreadCount;
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "无法加载通知";
  } finally {
    loading.value = false;
  }
}

function toggle(): void {
  open.value = !open.value;
  if (open.value) void refresh();
}

async function openItem(item: NotificationItem): Promise<void> {
  if (item.kind === "cc") {
    const ccId = item.id.startsWith("cc:") ? item.id.slice(3) : item.id;
    await api.markCcRead(item.instanceId, [ccId]).catch(() => undefined);
  }
  open.value = false;
  await router.push(`/instances/${item.instanceId}`);
}

function close(): void {
  open.value = false;
}

onMounted(() => {
  void refresh();
  timer = setInterval(() => void refresh(), 30_000);
});
onBeforeUnmount(() => {
  if (timer) clearInterval(timer);
});

watch(
  () => session.identity?.subject,
  () => void refresh(),
);
</script>

<template>
  <div class="notifications">
    <button
      type="button"
      class="icon-btn notifications__bell"
      :class="{ 'is-open': open }"
      :aria-expanded="open"
      aria-haspopup="dialog"
      aria-label="通知"
      data-testid="notification-bell"
      @click="toggle"
    >
      <AppIcon name="bell" :size="17" />
      <span v-if="unread > 0" class="notifications__dot" data-testid="notification-dot" />
    </button>

    <div v-if="open" class="notifications__scrim" @click="close" />
    <section v-if="open" class="notifications__panel" role="dialog" aria-label="通知" data-testid="notification-panel">
      <header class="notifications__head">
        <div>
          <p class="section-title">通知</p>
          <strong>{{ unread }} 条待处理</strong>
        </div>
        <button type="button" class="btn btn--sm btn--ghost" :disabled="loading" @click="refresh">
          {{ loading ? "刷新中…" : "刷新" }}
        </button>
      </header>

      <p v-if="error" class="notifications__error">{{ error }}</p>
      <p v-else-if="loading && items.length === 0" class="notifications__empty">正在加载…</p>
      <p v-else-if="items.length === 0" class="notifications__empty">没有未处理的通知</p>
      <ul v-else class="notifications__list">
        <li v-for="item in items" :key="item.id">
          <button type="button" class="notifications__item" @click="openItem(item)">
            <span :class="['notifications__kind', `notifications__kind--${item.kind}`]">
              {{ item.kind === "task" ? "待办" : "抄送" }}
            </span>
            <span class="notifications__copy">
              <span class="notifications__title">{{ item.instanceTitle }}</span>
              <span class="notifications__meta">{{ item.summary }} · {{ item.definitionKey }}</span>
            </span>
            <span class="notifications__time">{{ formatRelative(item.at) }}</span>
          </button>
        </li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.notifications {
  position: relative;
}

.notifications__bell {
  position: relative;
  border-color: var(--wf-border);
  background: var(--wf-surface);
}

.notifications__bell.is-open {
  border-color: var(--wf-primary);
  color: var(--wf-primary);
}

.notifications__dot {
  position: absolute;
  top: 7px;
  right: 7px;
  min-width: 13px;
  height: 13px;
  padding: 0 3px;
  border: 2px solid var(--wf-surface);
  border-radius: 999px;
  background: var(--wf-danger);
  color: #fff;
  font-size: 8px;
  font-weight: 700;
  line-height: 9px;
}

.notifications__scrim {
  position: fixed;
  z-index: 40;
  inset: 0;
}

.notifications__panel {
  position: absolute;
  z-index: 41;
  top: calc(100% + 10px);
  right: 0;
  width: min(380px, calc(100vw - 24px));
  max-height: min(560px, calc(100dvh - 90px));
  overflow: auto;
  border: 1px solid var(--wf-border);
  border-radius: 12px;
  background: var(--wf-surface);
  box-shadow: 0 18px 50px rgba(24, 31, 44, 0.16);
}

.notifications__head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 14px 10px;
  border-bottom: 1px solid var(--wf-border);
  background: var(--wf-surface);
}

.notifications__head strong {
  display: block;
  margin-top: 3px;
  font-size: 13px;
}

.notifications__empty,
.notifications__error {
  padding: 26px 16px;
  color: var(--wf-text-3);
  font-size: 12px;
  text-align: center;
}

.notifications__error {
  color: var(--wf-danger);
}

.notifications__list {
  margin: 0;
  padding: 6px;
  list-style: none;
}

.notifications__item {
  display: flex;
  width: 100%;
  align-items: flex-start;
  gap: 9px;
  padding: 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  text-align: left;
  cursor: pointer;
}

.notifications__item:hover {
  background: var(--wf-bg);
}

.notifications__kind {
  flex: none;
  margin-top: 1px;
  padding: 2px 6px;
  border-radius: 4px;
  font-size: 9px;
  font-weight: 700;
}

.notifications__kind--task {
  background: #eef3ff;
  color: var(--wf-primary);
}

.notifications__kind--cc {
  background: #fff4e8;
  color: #b25e09;
}

.notifications__copy {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
}

.notifications__title {
  overflow: hidden;
  color: var(--wf-text);
  font-size: 12.5px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.notifications__meta {
  overflow: hidden;
  color: var(--wf-text-3);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.notifications__time {
  flex: none;
  color: var(--wf-text-3);
  font-size: 9px;
}

@media (max-width: 900px) {
  .notifications__panel {
    position: fixed;
    top: 60px;
    right: 12px;
    left: 12px;
    width: auto;
    max-height: calc(100dvh - 80px);
  }
}
</style>
