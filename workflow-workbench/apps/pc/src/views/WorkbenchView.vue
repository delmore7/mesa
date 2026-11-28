<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import {
  api,
  ApiError,
  bucketLabels,
  definitionLabel,
  formatDateTime,
  formatDayHeading,
  formatRelative,
  greeting,
  type Bucket,
  type DefinitionSummary,
  type InstancePage,
  type InstanceSummary,
  type WorkbenchSummary,
} from "@workflow/client";
import AppIcon from "../components/AppIcon.vue";
import EmptyState from "../components/EmptyState.vue";
import ErrorState from "../components/ErrorState.vue";
import StatusPill from "../components/StatusPill.vue";
import UserAvatar from "../components/UserAvatar.vue";
import { session } from "../stores/session.ts";

const route = useRoute();
const router = useRouter();

const bucket = computed<Bucket>(() => {
  const value = String(route.params.bucket ?? "todo");
  return (["todo", "initiated", "cc", "done"].includes(value) ? value : "todo") as Bucket;
});

const tabs: Array<{ key: Bucket; label: string; icon: string }> = [
  { key: "todo", label: "待办", icon: "inbox" },
  { key: "initiated", label: "我发起的", icon: "send" },
  { key: "cc", label: "抄送我的", icon: "cc" },
  { key: "done", label: "已完成", icon: "done" },
];

const summary = ref<WorkbenchSummary | null>(null);
const summaryError = ref("");
const summaryLoading = ref(true);

const items = ref<InstanceSummary[]>([]);
const nextCursor = ref<string | null>(null);
const listLoading = ref(true);
const loadingMore = ref(false);
const listError = ref("");
const search = ref("");
const definitions = ref<Record<string, DefinitionSummary>>({});

let listController: AbortController | null = null;
let searchTimer: number | undefined;

const summaryCards = computed(() => [
  {
    key: "todo" as Bucket,
    label: "待我处理",
    value: summary.value?.todo ?? 0,
    hint: "等待你的审批",
    icon: "inbox",
    tone: "blue",
  },
  {
    key: "initiated" as Bucket,
    label: "我发起的",
    value: summary.value?.initiated ?? 0,
    hint: "累计发起流程",
    icon: "send",
    tone: "violet",
  },
  {
    key: "cc" as Bucket,
    label: "抄送我的",
    value: summary.value?.ccUnread ?? 0,
    hint: "未读抄送",
    icon: "cc",
    tone: "amber",
  },
  {
    key: "done" as Bucket,
    label: "已完成",
    value: summary.value?.done ?? 0,
    hint: "累计处理完成",
    icon: "done",
    tone: "green",
  },
]);

const bucketCounts = computed<Record<Bucket, number>>(() => ({
  todo: summary.value?.todo ?? 0,
  initiated: summary.value?.initiated ?? 0,
  cc: summary.value?.ccUnread ?? 0,
  done: summary.value?.done ?? 0,
}));

const heroText = computed(() => {
  const todo = summary.value?.todo ?? 0;
  if (todo === 0) return "今天没有待处理事项，可以检查一下发起的流程。";
  return `${todo} 个流程等待你处理，处理结果会实时写入流转记录。`;
});

const emptyCopy = computed(() => {
  if (search.value.trim()) {
    return { title: "没有匹配的流程", description: "试试流程名称、发起人或单号。" };
  }
  switch (bucket.value) {
    case "todo":
      return { title: "待办已清空", description: "当前没有需要你处理的流程。" };
    case "initiated":
      return { title: "还没有发起记录", description: "从发起流程中选一个模板发起审批。" };
    case "cc":
      return { title: "暂无抄送", description: "被抄送的流程会出现在这里。" };
    default:
      return { title: "暂无已完成流程", description: "你处理完成的流程会归档在这里。" };
  }
});

function definitionName(item: InstanceSummary): string {
  return definitions.value[item.definitionKey]?.name ?? definitionLabel(item.definitionKey);
}

async function loadSummary(): Promise<void> {
  summaryLoading.value = true;
  summaryError.value = "";
  try {
    summary.value = await api.getSummary();
  } catch (error) {
    summaryError.value = error instanceof Error ? error.message : "无法加载待办统计。";
  } finally {
    summaryLoading.value = false;
  }
}

async function loadDefinitions(): Promise<void> {
  try {
    const page = await api.listDefinitions();
    definitions.value = Object.fromEntries(page.items.map((item) => [item.key, item]));
  } catch {
    definitions.value = {};
  }
}

async function loadList(options: { append?: boolean } = {}): Promise<void> {
  listController?.abort();
  const controller = new AbortController();
  listController = controller;

  if (options.append) loadingMore.value = true;
  else listLoading.value = true;
  listError.value = "";

  try {
    const page: InstancePage = await api.listInstances(
      bucket.value,
      {
        search: search.value.trim() || undefined,
        limit: 50,
        cursor: options.append ? (nextCursor.value ?? undefined) : undefined,
      },
      controller.signal,
    );
    if (controller.signal.aborted) return;
    items.value = options.append ? [...items.value, ...page.items] : page.items;
    nextCursor.value = page.nextCursor;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    if (controller.signal.aborted) return;
    listError.value =
      error instanceof ApiError ? error.message : error instanceof Error ? error.message : "加载失败。";
  } finally {
    if (listController === controller) {
      listLoading.value = false;
      loadingMore.value = false;
    }
  }
}

function selectBucket(next: Bucket): void {
  if (next === bucket.value) return;
  void router.push({ name: "workbench", params: { bucket: next } });
}

function selectCard(next: Bucket): void {
  selectBucket(next);
}

function retryAll(): void {
  void loadSummary();
  void loadList();
}

watch(
  bucket,
  () => {
    items.value = [];
    nextCursor.value = null;
    void loadList();
  },
  { immediate: true },
);

watch(search, () => {
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    void loadList();
  }, 320);
});

onMounted(() => {
  void loadSummary();
  void loadDefinitions();
});

onBeforeUnmount(() => {
  listController?.abort();
  window.clearTimeout(searchTimer);
});
</script>

<template>
  <div class="workbench">
    <section class="hero">
      <div class="hero__copy">
        <p class="hero__date">{{ formatDayHeading() }}</p>
        <h2 class="hero__title">
          {{ greeting() }}，{{ session.identity?.name ?? "你好" }}
        </h2>
        <p class="hero__subtitle">{{ heroText }}</p>
      </div>
      <RouterLink class="btn btn--primary btn--lg hero__action" to="/definitions">
        <AppIcon name="spark" :size="15" />
        发起流程
      </RouterLink>
    </section>

    <div v-if="summaryError" class="summary-error">
      <ErrorState
        title="统计加载失败"
        :message="summaryError"
        @retry="loadSummary"
      />
    </div>

    <section class="summary" aria-label="工作台统计">
      <button
        v-for="card in summaryCards"
        :key="card.key"
        type="button"
        class="summary-card"
        :class="{ 'summary-card--active': bucket === card.key }"
        :aria-pressed="bucket === card.key"
        @click="selectCard(card.key)"
      >
        <span class="summary-card__icon" :class="`summary-card__icon--${card.tone}`">
          <AppIcon :name="card.icon" :size="18" />
        </span>
        <span class="summary-card__body">
          <span class="summary-card__label">{{ card.label }}</span>
          <span v-if="summaryLoading" class="skeleton summary-card__skeleton"></span>
          <span v-else class="summary-card__value">{{ card.value }}</span>
          <span class="summary-card__hint">{{ card.hint }}</span>
        </span>
        <AppIcon class="summary-card__chevron" name="chevron-right" :size="15" />
      </button>
    </section>

    <section class="inbox card">
      <header class="inbox__header">
        <div class="inbox__tabs" role="tablist" aria-label="流程分类">
          <button
            v-for="tab in tabs"
            :key="tab.key"
            type="button"
            role="tab"
            class="inbox__tab"
            :class="{ 'inbox__tab--active': bucket === tab.key }"
            :aria-selected="bucket === tab.key"
            @click="selectBucket(tab.key)"
          >
            {{ tab.label }}
            <span v-if="!summaryLoading" class="inbox__tab-count">{{ bucketCounts[tab.key] }}</span>
          </button>
        </div>

        <div class="inbox__tools">
          <label class="search">
            <AppIcon name="search" :size="15" />
            <input
              v-model="search"
              type="search"
              class="search__input"
              placeholder="搜索流程、发起人"
              aria-label="搜索流程"
            />
          </label>
          <button type="button" class="icon-btn inbox__refresh" title="刷新" @click="loadList()">
            <AppIcon name="refresh" :size="16" />
          </button>
        </div>
      </header>

      <div class="inbox__body">
        <div v-if="listLoading" class="skeleton-list" aria-label="正在加载">
          <div v-for="index in 5" :key="index" class="skeleton-row">
            <span class="skeleton skeleton-row__icon"></span>
            <span class="skeleton skeleton-row__title"></span>
            <span class="skeleton skeleton-row__meta"></span>
            <span class="skeleton skeleton-row__pill"></span>
          </div>
        </div>

        <ErrorState
          v-else-if="listError"
          title="流程列表加载失败"
          :message="listError"
          @retry="loadList()"
        />

        <EmptyState
          v-else-if="!items.length"
          :title="emptyCopy.title"
          :description="emptyCopy.description"
          :icon="bucket === 'done' ? 'done' : bucket === 'cc' ? 'cc' : 'inbox'"
        >
          <RouterLink
            v-if="bucket === 'initiated' || bucket === 'todo'"
            class="btn btn--sm empty-action"
            to="/definitions"
          >
            浏览流程
          </RouterLink>
        </EmptyState>

        <ul v-else class="rows">
          <li v-for="item in items" :key="item.id" class="row">
            <RouterLink class="row__link" :to="{ name: 'instance', params: { id: item.id } }">
              <span class="row__identity">
                <UserAvatar :name="item.applicant.name" :size="32" />
                <span class="row__main">
                  <span class="row__title-line">
                    <span class="row__title">{{ item.title }}</span>
                    <span v-if="bucket === 'todo'" class="row__todo-flag">待处理</span>
                  </span>
                  <span class="row__meta-line">
                    <span>{{ definitionName(item) }}</span>
                    <template v-if="item.businessKey">
                      <span class="row__dot">·</span>
                      <span class="mono">{{ item.businessKey }}</span>
                    </template>
                  </span>
                </span>
              </span>

              <span class="row__applicant">
                <span class="row__mobile-label">发起人</span>
                {{ item.applicant.name }}
              </span>

              <span class="row__node">
                <span class="row__mobile-label">当前节点</span>
                <span v-if="item.currentNodeName" class="row__node-name">{{ item.currentNodeName }}</span>
                <span v-else class="muted">已结束</span>
              </span>

              <span class="row__time" :title="formatDateTime(item.updatedAt)">
                {{ formatRelative(item.updatedAt) }}
              </span>

              <StatusPill :status="item.status" />

              <span class="row__chevron"><AppIcon name="chevron-right" :size="14" /></span>
            </RouterLink>
          </li>
        </ul>

        <div v-if="nextCursor && !listLoading" class="inbox__more">
          <button type="button" class="btn btn--sm" :disabled="loadingMore" @click="loadList({ append: true })">
            {{ loadingMore ? "加载中…" : "加载更多" }}
          </button>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.workbench {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.hero {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 20px;
  padding: 6px 2px 2px;
}

.hero__date {
  color: var(--wf-text-3);
  font-size: 10.5px;
  font-weight: 550;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}

.hero__title {
  margin-top: 7px;
  color: var(--wf-text);
  font-size: clamp(23px, 2.2vw, 29px);
  font-weight: 650;
  letter-spacing: -0.035em;
  line-height: 1.2;
}

.hero__subtitle {
  margin-top: 5px;
  color: var(--wf-text-2);
  font-size: 12.5px;
}

.hero__action {
  flex: none;
}

.summary {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}

.summary-card {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  padding: 14px 14px 13px;
  border: 1px solid var(--wf-border);
  border-radius: var(--wf-radius-lg);
  background: var(--wf-surface);
  box-shadow: var(--wf-shadow-soft);
  text-align: left;
  cursor: pointer;
  transition: border-color 0.16s ease, box-shadow 0.16s ease, transform 0.16s ease;
}

.summary-card:hover {
  border-color: var(--wf-border-hover);
  box-shadow: var(--wf-shadow);
  transform: translateY(-1px);
}

.summary-card--active {
  border-color: rgba(51, 92, 255, 0.38);
  box-shadow: 0 0 0 1px rgba(51, 92, 255, 0.08), var(--wf-shadow-soft);
}

.summary-card__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  flex: none;
  border-radius: 10px;
  background: var(--wf-surface-2);
  color: var(--wf-text-2);
}

.summary-card__icon--blue {
  background: var(--wf-accent-soft);
  color: var(--wf-accent);
}

.summary-card__icon--violet {
  background: #f2edff;
  color: #6d4bc4;
}

.summary-card__icon--amber {
  background: var(--wf-amber-soft);
  color: var(--wf-amber);
}

.summary-card__icon--green {
  background: var(--wf-green-soft);
  color: var(--wf-green);
}

.summary-card__body {
  display: grid;
  min-width: 0;
  flex: 1;
  grid-template-columns: auto 1fr;
  align-items: baseline;
  column-gap: 6px;
}

.summary-card__label {
  grid-column: 1 / -1;
  overflow: hidden;
  color: var(--wf-text-3);
  font-size: 11px;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.summary-card__value {
  color: var(--wf-text);
  font-size: 23px;
  font-weight: 650;
  letter-spacing: -0.035em;
  line-height: 1.15;
  font-variant-numeric: tabular-nums;
}

.summary-card__skeleton {
  width: 34px;
  height: 23px;
  margin: 2px 0;
}

.summary-card__hint {
  overflow: hidden;
  color: var(--wf-text-3);
  font-size: 9.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.summary-card__chevron {
  flex: none;
  color: var(--wf-text-3);
  opacity: 0.55;
}

.summary-error {
  margin-bottom: -4px;
}

.inbox {
  overflow: hidden;
}

.inbox__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 8px 14px 0;
  border-bottom: 1px solid var(--wf-border);
}

.inbox__tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  overflow-x: auto;
  scrollbar-width: none;
}

.inbox__tabs::-webkit-scrollbar {
  display: none;
}

.inbox__tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 42px;
  padding: 0 12px;
  border: 0;
  background: transparent;
  color: var(--wf-text-3);
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}

.inbox__tab::after {
  position: absolute;
  right: 10px;
  bottom: -1px;
  left: 10px;
  height: 2px;
  border-radius: 2px 2px 0 0;
  background: transparent;
  content: "";
}

.inbox__tab:hover {
  color: var(--wf-text);
}

.inbox__tab--active {
  color: var(--wf-text);
  font-weight: 600;
}

.inbox__tab--active::after {
  background: var(--wf-accent);
}

.inbox__tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 17px;
  height: 17px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--wf-surface-3);
  color: var(--wf-text-3);
  font-size: 9.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.inbox__tab--active .inbox__tab-count {
  background: var(--wf-accent-soft);
  color: var(--wf-accent-strong);
}

.inbox__tools {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}

.search {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 188px;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--wf-border);
  border-radius: 7px;
  background: var(--wf-surface-2);
  color: var(--wf-text-3);
  transition: border-color 0.15s ease, background 0.15s ease;
}

.search:focus-within {
  border-color: var(--wf-accent);
  background: var(--wf-surface);
}

.search__input {
  width: 100%;
  min-width: 0;
  padding: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--wf-text);
  font-size: 11.5px;
}

.search__input::placeholder {
  color: var(--wf-text-3);
}

.inbox__refresh {
  width: 30px;
  height: 30px;
}

.inbox__body {
  padding: 0;
}

.rows {
  display: flex;
  flex-direction: column;
}

.row {
  border-bottom: 1px solid var(--wf-border);
}

.row:last-child {
  border-bottom: 0;
}

.row__link {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 104px 132px 92px 70px 14px;
  align-items: center;
  gap: 12px;
  padding: 12px 16px;
  transition: background 0.13s ease;
}

.row__link:hover {
  background: var(--wf-bg-elevated);
}

.row__identity {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.row__main {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}

.row__title-line {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.row__title {
  overflow: hidden;
  color: var(--wf-text);
  font-size: 12.5px;
  font-weight: 550;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row__todo-flag {
  flex: none;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--wf-accent-soft);
  color: var(--wf-accent-strong);
  font-size: 9px;
  font-weight: 600;
  line-height: 16px;
}

.row__meta-line {
  display: flex;
  align-items: center;
  gap: 5px;
  overflow: hidden;
  color: var(--wf-text-3);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row__dot {
  opacity: 0.5;
}

.row__applicant,
.row__node,
.row__time {
  overflow: hidden;
  color: var(--wf-text-2);
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row__node-name {
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--wf-surface-2);
  color: var(--wf-text-2);
  font-size: 10.5px;
  text-overflow: ellipsis;
  vertical-align: middle;
  white-space: nowrap;
}

.row__time {
  color: var(--wf-text-3);
  font-variant-numeric: tabular-nums;
}

.row__chevron {
  display: inline-flex;
  color: var(--wf-text-3);
  opacity: 0.45;
}

.row__mobile-label {
  display: none;
}

.skeleton-list {
  padding: 4px 0;
}

.skeleton-row {
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr) 150px 70px;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--wf-border);
}

.skeleton-row:last-child {
  border-bottom: 0;
}

.skeleton-row__icon {
  width: 32px;
  height: 32px;
  border-radius: 50%;
}

.skeleton-row__title {
  width: min(340px, 70%);
  height: 12px;
}

.skeleton-row__meta {
  width: 90%;
  height: 10px;
}

.skeleton-row__pill {
  width: 58px;
  height: 20px;
  border-radius: 999px;
}

.inbox__more {
  display: flex;
  justify-content: center;
  padding: 14px;
  border-top: 1px solid var(--wf-border);
}

.empty-action {
  margin-top: 14px;
}

@media (max-width: 1120px) {
  .row__link {
    grid-template-columns: minmax(0, 1fr) 96px 84px 70px 14px;
  }

  .row__node {
    display: none;
  }
}

@media (max-width: 900px) {
  .workbench {
    gap: 14px;
  }

  .hero {
    align-items: flex-start;
    padding: 2px 2px 0;
  }

  .hero__date {
    font-size: 9.5px;
  }

  .hero__title {
    margin-top: 4px;
    font-size: 22px;
  }

  .hero__subtitle {
    max-width: 250px;
    margin-top: 4px;
    font-size: 11.5px;
    line-height: 1.6;
  }

  .hero__action {
    height: 34px;
    padding: 0 11px;
    font-size: 12px;
  }

  .summary {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 9px;
  }

  .summary-card {
    gap: 9px;
    padding: 11px;
    border-radius: 11px;
  }

  .summary-card__icon {
    width: 32px;
    height: 32px;
    border-radius: 9px;
  }

  .summary-card__value {
    font-size: 20px;
  }

  .summary-card__hint {
    display: none;
  }

  .summary-card__chevron {
    display: none;
  }

  .inbox {
    border-radius: 12px;
  }

  .inbox__header {
    flex-wrap: wrap;
    gap: 8px;
    padding: 2px 10px 0;
  }

  .inbox__tabs {
    width: 100%;
    gap: 0;
  }

  .inbox__tab {
    height: 40px;
    flex: 1;
    justify-content: center;
    padding: 0 4px;
    font-size: 11.5px;
  }

  .inbox__tab::after {
    right: 6px;
    left: 6px;
  }

  .inbox__tools {
    display: none;
  }

  .row__link {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas:
      "identity status"
      "meta meta";
    gap: 6px 10px;
    padding: 12px;
  }

  .row__identity {
    grid-area: identity;
  }

  .row__applicant,
  .row__node,
  .row__chevron {
    display: none;
  }

  .row__time {
    grid-area: meta;
    padding-left: 42px;
    color: var(--wf-text-3);
    font-size: 10.5px;
  }

  .row__time::before {
    content: "更新于 ";
  }

  .row .pill {
    grid-area: status;
    align-self: start;
  }

  .row__title {
    font-size: 13px;
  }

  .row__meta-line {
    font-size: 10px;
  }

  .skeleton-row {
    grid-template-columns: 32px minmax(0, 1fr);
  }

  .skeleton-row__meta,
  .skeleton-row__pill {
    display: none;
  }
}
</style>
