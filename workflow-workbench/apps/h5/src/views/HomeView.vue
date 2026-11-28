<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import {
  api,
  ApiError,
  definitionLabel,
  formatDayHeading,
  formatRelative,
  greeting,
  type Bucket,
  type DefinitionSummary,
  type InstanceSummary,
} from "@workflow/client";
import MAvatar from "../components/MAvatar.vue";
import MEmpty from "../components/MEmpty.vue";
import MError from "../components/MError.vue";
import MIcon from "../components/MIcon.vue";
import MStatusTag from "../components/MStatusTag.vue";
import { session } from "../stores/session.ts";
import { refreshSummary, workbench } from "../stores/workbench.ts";

const route = useRoute();
const router = useRouter();

const bucket = computed<Bucket>(() => {
  const value = String(route.params.bucket ?? "todo");
  return (["todo", "initiated", "cc", "done"].includes(value) ? value : "todo") as Bucket;
});

const tabs: Array<{ key: Bucket; label: string }> = [
  { key: "todo", label: "待办" },
  { key: "initiated", label: "我发起" },
  { key: "cc", label: "抄送" },
  { key: "done", label: "已完成" },
];

const stats = computed(() => [
  { key: "todo" as Bucket, label: "待我处理", value: workbench.summary?.todo ?? 0, tone: "blue" },
  {
    key: "initiated" as Bucket,
    label: "我发起的",
    value: workbench.summary?.initiated ?? 0,
    tone: "violet",
  },
  {
    key: "cc" as Bucket,
    label: "抄送我的",
    value: workbench.summary?.ccUnread ?? 0,
    tone: "amber",
  },
  { key: "done" as Bucket, label: "已完成", value: workbench.summary?.done ?? 0, tone: "green" },
]);

const counts = computed<Record<Bucket, number>>(() => ({
  todo: workbench.summary?.todo ?? 0,
  initiated: workbench.summary?.initiated ?? 0,
  cc: workbench.summary?.ccUnread ?? 0,
  done: workbench.summary?.done ?? 0,
}));

const items = ref<InstanceSummary[]>([]);
const nextCursor = ref<string | null>(null);
const listLoading = ref(true);
const loadingMore = ref(false);
const listError = ref("");
const search = ref("");
const definitions = ref<Record<string, DefinitionSummary>>({});

let listController: AbortController | null = null;
let searchTimer: number | undefined;

const heroText = computed(() => {
  const todo = workbench.summary?.todo ?? 0;
  if (todo === 0) return "待办已清空，可以检查一下发起的流程。";
  return `${todo} 个流程等待你处理`;
});

const emptyCopy = computed(() => {
  if (search.value.trim()) return { title: "没有匹配的流程", description: "试试流程名称、发起人或单号。" };
  switch (bucket.value) {
    case "todo":
      return { title: "待办已清空", description: "当前没有需要你处理的流程。" };
    case "initiated":
      return { title: "还没有发起记录", description: "从流程模板中发起第一个审批。" };
    case "cc":
      return { title: "暂无抄送", description: "被抄送的流程会出现在这里。" };
    default:
      return { title: "暂无已完成流程", description: "处理完成的流程会归档在这里。" };
  }
});

function definitionName(item: InstanceSummary): string {
  return definitions.value[item.definitionKey]?.name ?? definitionLabel(item.definitionKey);
}

function badgeText(value: number): string {
  return value > 99 ? "99+" : String(value);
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
    const page = await api.listInstances(
      bucket.value,
      {
        search: search.value.trim() || undefined,
        limit: 30,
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
      error instanceof ApiError
        ? error.message
        : error instanceof Error
          ? error.message
          : "加载失败。";
  } finally {
    if (listController === controller) {
      listLoading.value = false;
      loadingMore.value = false;
    }
  }
}

function selectBucket(next: Bucket): void {
  if (next === bucket.value) return;
  void router.push({ name: "home", params: { bucket: next } });
}

function refreshAll(): void {
  void refreshSummary();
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
  searchTimer = window.setTimeout(() => void loadList(), 320);
});

onMounted(() => {
  void refreshSummary();
  void loadDefinitions();
});

onBeforeUnmount(() => {
  listController?.abort();
  window.clearTimeout(searchTimer);
});
</script>

<template>
  <div class="home">
    <header class="hero">
      <div class="hero__orb" aria-hidden="true"></div>
      <div class="hero__top">
        <div class="hero__hello">
          <p class="hero__date">{{ formatDayHeading() }}</p>
          <h1>{{ greeting() }}，{{ session.identity?.name ?? "你好" }}</h1>
        </div>
        <RouterLink to="/me" class="hero__avatar m-press" aria-label="我的">
          <MAvatar :name="session.identity?.name ?? '我'" :size="42" />
        </RouterLink>
      </div>

      <div class="hero__focus">
        <div>
          <p class="hero__focus-label">待我处理</p>
          <p class="hero__focus-value">
            <strong>{{ counts.todo }}</strong>
            <span>个流程</span>
          </p>
          <p class="hero__focus-hint">{{ heroText }}</p>
        </div>
        <RouterLink to="/definitions" class="hero__cta m-press">
          <MIcon name="plus" :size="16" />
          发起审批
        </RouterLink>
      </div>
    </header>

    <main class="m-page m-page--tabbar">
      <section class="stats" aria-label="工作台统计">
        <button
          v-for="card in stats"
          :key="card.key"
          type="button"
          class="stat m-press"
          :class="[`stat--${card.tone}`, { 'stat--active': bucket === card.key }]"
          @click="selectBucket(card.key)"
        >
          <span class="stat__label">{{ card.label }}</span>
          <span class="stat__value">{{ card.value }}</span>
        </button>
      </section>

      <section class="inbox">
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
            <span v-if="counts[tab.key] > 0" class="inbox__count">{{ badgeText(counts[tab.key]) }}</span>
          </button>
        </div>

        <div class="inbox__tools">
          <label class="search">
            <MIcon name="search" :size="16" />
            <input
              v-model="search"
              type="search"
              class="search__input"
              placeholder="搜索流程、发起人"
              aria-label="搜索流程"
            />
          </label>
          <button type="button" class="icon-btn m-press" aria-label="刷新" @click="refreshAll">
            <MIcon name="refresh" :size="18" />
          </button>
        </div>

        <div v-if="listLoading" class="task-list" aria-label="正在加载">
          <div v-for="index in 4" :key="index" class="task-card task-card--skeleton">
            <div class="m-skeleton" style="width: 62%; height: 15px"></div>
            <div class="m-skeleton" style="width: 42%; height: 11px"></div>
            <div class="m-skeleton" style="width: 78%; height: 11px"></div>
          </div>
        </div>

        <MError
          v-else-if="listError"
          title="流程列表加载失败"
          :message="listError"
          @retry="loadList()"
        />

        <MEmpty
          v-else-if="!items.length"
          :title="emptyCopy.title"
          :description="emptyCopy.description"
          :icon="bucket === 'done' ? 'done' : bucket === 'cc' ? 'cc' : 'inbox'"
        >
          <RouterLink
            v-if="bucket === 'todo' || bucket === 'initiated'"
            to="/definitions"
            class="empty-link"
          >
            浏览流程模板
          </RouterLink>
        </MEmpty>

        <ul v-else class="task-list">
          <li v-for="item in items" :key="item.id">
            <RouterLink
              :to="{ name: 'instance', params: { id: item.id } }"
              class="task-card m-press"
            >
              <div class="task-card__top">
                <span class="task-card__title">{{ item.title }}</span>
                <MStatusTag :status="item.status" size="sm" />
              </div>
              <p class="task-card__meta">
                <span>{{ definitionName(item) }}</span>
                <template v-if="item.businessKey">
                  <span class="task-card__dot">·</span>
                  <span class="m-mono">{{ item.businessKey }}</span>
                </template>
              </p>
              <div class="task-card__foot">
                <span class="task-card__person">
                  <MAvatar :name="item.applicant.name" :size="20" />
                  {{ item.applicant.name }}
                </span>
                <span v-if="item.currentNodeName" class="task-card__node">
                  {{ item.currentNodeName }}
                </span>
                <span class="task-card__time">{{ formatRelative(item.updatedAt) }}</span>
              </div>
            </RouterLink>
          </li>
        </ul>

        <div v-if="nextCursor && !listLoading" class="inbox__more">
          <button type="button" class="more-btn m-press" :disabled="loadingMore" @click="loadList({ append: true })">
            {{ loadingMore ? "加载中…" : "加载更多" }}
          </button>
        </div>
      </section>
    </main>
  </div>
</template>

<style scoped>
.home {
  min-height: 100dvh;
  background: var(--m-bg);
}

.hero {
  position: relative;
  overflow: hidden;
  padding: calc(22px + var(--m-safe-top)) 20px 58px;
  border-radius: 0 0 26px 26px;
  background:
    radial-gradient(circle at 88% 0%, rgba(51, 92, 255, 0.48), transparent 48%),
    linear-gradient(160deg, #101a33 0%, #17264a 62%, #1a2f5e 100%);
  color: #fff;
}

.hero__orb {
  position: absolute;
  right: -60px;
  bottom: -110px;
  width: 240px;
  height: 240px;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(86, 125, 255, 0.32), transparent 68%);
}

.hero__top {
  position: relative;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
}

.hero__date {
  color: rgba(199, 211, 255, 0.62);
  font-size: 11px;
  font-weight: 550;
  letter-spacing: 0.04em;
}

.hero__hello h1 {
  margin-top: 6px;
  font-size: 21px;
  font-weight: 650;
  letter-spacing: -0.03em;
}

.hero__avatar {
  flex: none;
  padding: 2px;
  border: 1.5px solid rgba(255, 255, 255, 0.34);
  border-radius: 50%;
}

.hero__focus {
  position: relative;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 14px;
  margin-top: 24px;
}

.hero__focus-label {
  color: rgba(214, 223, 255, 0.72);
  font-size: 12px;
}

.hero__focus-value {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-top: 2px;
}

.hero__focus-value strong {
  font-size: 38px;
  font-weight: 680;
  letter-spacing: -0.05em;
  line-height: 1.05;
  font-variant-numeric: tabular-nums;
}

.hero__focus-value span {
  color: rgba(214, 223, 255, 0.7);
  font-size: 12.5px;
}

.hero__focus-hint {
  margin-top: 4px;
  color: rgba(214, 223, 255, 0.5);
  font-size: 11px;
}

.hero__cta {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 5px;
  min-height: 40px;
  padding: 0 15px;
  border: 1px solid rgba(255, 255, 255, 0.2);
  border-radius: var(--m-radius-pill);
  background: rgba(255, 255, 255, 0.13);
  color: #fff;
  font-size: 13px;
  font-weight: 600;
  backdrop-filter: blur(8px);
}

.m-page {
  margin-top: -40px;
}

.stats {
  position: relative;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 9px;
}

.stat {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 15px 14px;
  border: 1px solid var(--m-border);
  border-radius: var(--m-radius-lg);
  background: var(--m-surface);
  box-shadow: var(--m-shadow);
  text-align: left;
}

.stat--active {
  border-color: rgba(51, 92, 255, 0.42);
  box-shadow: 0 0 0 1px rgba(51, 92, 255, 0.08), var(--m-shadow);
}

.stat__label {
  color: var(--m-text-3);
  font-size: 12px;
  font-weight: 550;
}

.stat__value {
  color: var(--m-text);
  font-size: 22px;
  font-weight: 670;
  letter-spacing: -0.04em;
  font-variant-numeric: tabular-nums;
}

.stat--blue .stat__value {
  color: var(--m-accent);
}

.stat--violet .stat__value {
  color: var(--m-violet);
}

.stat--amber .stat__value {
  color: var(--m-amber);
}

.stat--green .stat__value {
  color: var(--m-green);
}

.inbox {
  overflow: hidden;
  border: 1px solid var(--m-border);
  border-radius: var(--m-radius-lg);
  background: var(--m-surface);
  box-shadow: var(--m-shadow);
}

.inbox__tabs {
  display: flex;
  gap: 2px;
  padding: 5px 8px 0;
  border-bottom: 1px solid var(--m-border);
}

.inbox__tab {
  position: relative;
  display: inline-flex;
  height: 44px;
  flex: 1;
  align-items: center;
  justify-content: center;
  gap: 4px;
  color: var(--m-text-3);
  font-size: 13px;
  font-weight: 550;
  white-space: nowrap;
}

.inbox__tab::after {
  position: absolute;
  right: 12px;
  bottom: -1px;
  left: 12px;
  height: 2.5px;
  border-radius: 3px 3px 0 0;
  background: transparent;
  content: "";
}

.inbox__tab--active {
  color: var(--m-text);
  font-weight: 650;
}

.inbox__tab--active::after {
  background: var(--m-accent);
}

.inbox__count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: var(--m-radius-pill);
  background: var(--m-surface-3);
  color: var(--m-text-3);
  font-size: 9.5px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}

.inbox__tab--active .inbox__count {
  background: var(--m-accent-soft);
  color: var(--m-accent-strong);
}

.inbox__tools {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--m-border);
}

.search {
  display: flex;
  height: 38px;
  flex: 1;
  align-items: center;
  gap: 7px;
  padding: 0 11px;
  border-radius: var(--m-radius-pill);
  background: var(--m-surface-2);
  color: var(--m-text-3);
}

.search__input {
  width: 100%;
  min-width: 0;
  padding: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--m-text);
  font-size: 16px;
}

.search__input::placeholder {
  color: var(--m-text-4);
  font-size: 13.5px;
}

.icon-btn {
  display: grid;
  width: 38px;
  height: 38px;
  flex: none;
  place-items: center;
  border-radius: 50%;
  background: var(--m-surface-2);
  color: var(--m-text-2);
}

.task-list {
  display: flex;
  flex-direction: column;
}

.task-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 14px 14px 13px;
  border-bottom: 1px solid var(--m-border);
  background: var(--m-surface);
}

.task-card:last-child {
  border-bottom: 0;
}

.task-card--skeleton {
  gap: 9px;
}

.task-card__top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.task-card__title {
  overflow: hidden;
  flex: 1;
  color: var(--m-text);
  font-size: 15px;
  font-weight: 620;
  letter-spacing: -0.01em;
  line-height: 1.35;
  text-overflow: ellipsis;
}

.task-card__meta {
  display: flex;
  align-items: center;
  gap: 5px;
  overflow: hidden;
  color: var(--m-text-3);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-card__dot {
  opacity: 0.5;
}

.task-card__foot {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 3px;
  color: var(--m-text-3);
  font-size: 11.5px;
}

.task-card__person {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--m-text-2);
}

.task-card__node {
  overflow: hidden;
  padding: 1px 7px;
  border-radius: 5px;
  background: var(--m-surface-2);
  color: var(--m-text-2);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-card__time {
  margin-left: auto;
  flex: none;
  color: var(--m-text-4);
  font-size: 10.5px;
}

.inbox__more {
  display: flex;
  justify-content: center;
  padding: 12px;
  border-top: 1px solid var(--m-border);
}

.more-btn {
  min-width: 120px;
  height: 38px;
  border-radius: var(--m-radius-pill);
  background: var(--m-surface-2);
  color: var(--m-text-2);
  font-size: 13px;
  font-weight: 550;
}

.empty-link {
  margin-top: 8px;
  color: var(--m-accent);
  font-size: 13px;
  font-weight: 600;
}
</style>
