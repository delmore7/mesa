<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import {
  api,
  categoryTone,
  flattenCategory,
  groupByCategory,
  type CategoryGroup,
  type DefinitionSummary,
} from "@workflow/client";
import EmptyState from "../components/EmptyState.vue";
import ErrorState from "../components/ErrorState.vue";

const router = useRouter();
const definitions = ref<DefinitionSummary[]>([]);
const loading = ref(true);
const error = ref("");
const search = ref("");
/** Category paths the user collapsed. */
const collapsed = ref<Set<string>>(new Set());

async function load(): Promise<void> {
  loading.value = true;
  error.value = "";
  try {
    definitions.value = await api.listAllDefinitions();
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "无法加载流程定义。";
  } finally {
    loading.value = false;
  }
}

const searching = computed(() => search.value.trim().length > 0);

const filtered = computed(() => {
  const needle = search.value.trim().toLowerCase();
  if (!needle) return definitions.value;
  return definitions.value.filter((definition) =>
    `${definition.name} ${definition.key} ${definition.description ?? ""} ${
      definition.category ?? ""
    }`
      .toLowerCase()
      .includes(needle),
  );
});

const groups = computed(() => groupByCategory(filtered.value));

const rowsOf = flattenCategory;

function isOpen(group: CategoryGroup): boolean {
  // A search must not hide matches behind a collapsed branch.
  return searching.value || !collapsed.value.has(group.path);
}

function toggle(group: CategoryGroup): void {
  const next = new Set(collapsed.value);
  if (next.has(group.path)) next.delete(group.path);
  else next.add(group.path);
  collapsed.value = next;
}

function start(definition: DefinitionSummary): void {
  void router.push({ name: "start", params: { key: definition.key } });
}

onMounted(load);
</script>

<template>
  <section class="definitions">
    <header class="definitions__head">
      <div>
        <p class="definitions__eyebrow">流程中心</p>
        <h1>发起流程</h1>
        <p class="definitions__lead">按业务大类浏览已发布流程，或直接搜索名称定位。</p>
      </div>
      <div class="definitions__tools">
        <label class="definitions__search">
          <input
            v-model="search"
            type="search"
            placeholder="搜索流程名称或分类"
            aria-label="搜索流程"
          />
        </label>
        <button type="button" class="btn btn--sm" :disabled="loading" @click="load">
          刷新
        </button>
      </div>
    </header>

    <ErrorState v-if="error" :message="error" @retry="load" />

    <div v-else-if="loading" class="category-grid" aria-busy="true">
      <div v-for="index in 3" :key="index" class="category category--skeleton" />
    </div>

    <EmptyState
      v-else-if="!groups.length"
      :title="searching ? '没有匹配的流程' : '还没有已发布的流程'"
      :description="
        searching
          ? '换个关键词试试，或清空搜索。'
          : '在设计器中创建并发布第一个流程后，会出现在这里。'
      "
      icon="definitions"
    />

    <div v-else class="category-grid">
      <section
        v-for="group in groups"
        :key="group.path"
        class="category"
        :class="`category--tone-${categoryTone(group.path)}`"
      >
        <header class="category__head">
          <button
            type="button"
            class="category__toggle"
            :aria-expanded="isOpen(group)"
            @click="toggle(group)"
          >
            <span class="category__mark" aria-hidden="true">{{ group.name.slice(0, 1) }}</span>
            <span class="category__name">{{ group.name }}</span>
            <span class="category__count">{{ group.count }}</span>
            <span
              class="category__chevron"
              :class="{ 'category__chevron--open': isOpen(group) }"
              aria-hidden="true"
            >
              ›
            </span>
          </button>
        </header>

        <ul v-show="isOpen(group)" class="category__list">
          <template v-for="row in rowsOf(group)" :key="row.key">
            <li v-if="row.kind === 'subhead'" class="category__subhead">
              {{ row.group.name }}
              <span class="category__subhead-count">{{ row.group.count }}</span>
            </li>
            <li v-else>
              <button
                type="button"
                class="flow-entry"
                :class="{ 'flow-entry--off': !row.definition.latestPublishedVersion }"
                :disabled="!row.definition.latestPublishedVersion"
                :title="row.definition.description || row.definition.key"
                @click="start(row.definition)"
              >
                <span class="flow-entry__name">{{ row.definition.name }}</span>
                <span v-if="row.definition.latestPublishedVersion" class="flow-entry__version">
                  v{{ row.definition.latestPublishedVersion }}
                </span>
                <span v-else class="flow-entry__tag">未发布</span>
              </button>
            </li>
          </template>
        </ul>
      </section>
    </div>
  </section>
</template>

<style scoped>
.definitions {
  display: flex;
  flex-direction: column;
  gap: 22px;
}

.definitions__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
}

.definitions__tools {
  display: flex;
  flex: none;
  align-items: center;
  gap: 10px;
}

.definitions__search {
  display: flex;
  width: 260px;
  height: 36px;
  align-items: center;
  padding: 0 11px;
  border: 1px solid var(--wf-border-strong);
  border-radius: 8px;
  background: var(--wf-surface);
}

.definitions__search:focus-within {
  border-color: var(--wf-accent);
  box-shadow: 0 0 0 3px var(--wf-accent-ring);
}

.definitions__search input {
  min-width: 0;
  flex: 1;
  border: none;
  background: none;
  color: var(--wf-text);
  font-family: inherit;
  font-size: 13px;
  outline: none;
}

.definitions__search input::placeholder {
  color: var(--wf-text-3);
}

/* Columns fill the width; each card keeps a readable line length. */
.category-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  align-items: start;
  gap: 16px;
}

.category {
  overflow: hidden;
  border: 1px solid var(--wf-border);
  border-top: 3px solid var(--cat-color);
  border-radius: var(--wf-radius);
  background: var(--wf-surface);
  box-shadow: var(--wf-shadow-soft);
}

.category--skeleton {
  min-height: 180px;
  animation: category-pulse 1.2s ease-in-out infinite;
}

@keyframes category-pulse {
  50% {
    opacity: 0.55;
  }
}

.category__head {
  border-bottom: 1px solid var(--wf-border);
}

.category__toggle {
  display: flex;
  width: 100%;
  min-height: 48px;
  align-items: center;
  gap: 9px;
  padding: 10px 14px;
  border: none;
  background: none;
  color: var(--wf-text);
  cursor: pointer;
  text-align: left;
}

.category__toggle:hover {
  background: var(--wf-surface-2);
}

.category__toggle:focus-visible {
  outline: 2px solid var(--wf-accent);
  outline-offset: -2px;
}

.category__mark {
  display: grid;
  width: 26px;
  height: 26px;
  flex: none;
  place-items: center;
  border-radius: 7px;
  background: var(--cat-soft);
  color: var(--cat-color);
  font-size: 12px;
  font-weight: 650;
}

.category__name {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  font-size: 14px;
  font-weight: 620;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.category__count {
  flex: none;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--cat-soft);
  color: var(--cat-color);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.category__chevron {
  flex: none;
  color: var(--wf-text-3);
  font-size: 16px;
  line-height: 1;
  transition: transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1);
}

.category__chevron--open {
  transform: rotate(90deg);
}

.category__list {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 6px 0 8px;
  list-style: none;
}

.category__subhead {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 8px 16px 3px;
  color: var(--wf-text-3);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.01em;
}

.category__subhead-count {
  font-variant-numeric: tabular-nums;
  font-weight: 500;
  opacity: 0.8;
}

.flow-entry {
  display: flex;
  width: 100%;
  min-height: 34px;
  align-items: center;
  gap: 8px;
  padding: 6px 16px 6px 16px;
  border: none;
  background: none;
  color: var(--wf-text-2);
  cursor: pointer;
  text-align: left;
}

.flow-entry:hover {
  background: var(--wf-accent-soft);
  color: var(--wf-accent-strong);
}

.flow-entry:focus-visible {
  outline: 2px solid var(--wf-accent);
  outline-offset: -2px;
}

.flow-entry__name {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.flow-entry--off {
  cursor: not-allowed;
  opacity: 0.62;
}

.flow-entry__version,
.flow-entry__tag {
  flex: none;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--wf-surface-3);
  color: var(--wf-text-3);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}

/* Eight category slots; the index comes from the category name hash. */
.category--tone-0 {
  --cat-color: var(--wf-cat-0);
  --cat-soft: var(--wf-cat-0-soft);
}
.category--tone-1 {
  --cat-color: var(--wf-cat-1);
  --cat-soft: var(--wf-cat-1-soft);
}
.category--tone-2 {
  --cat-color: var(--wf-cat-2);
  --cat-soft: var(--wf-cat-2-soft);
}
.category--tone-3 {
  --cat-color: var(--wf-cat-3);
  --cat-soft: var(--wf-cat-3-soft);
}
.category--tone-4 {
  --cat-color: var(--wf-cat-4);
  --cat-soft: var(--wf-cat-4-soft);
}
.category--tone-5 {
  --cat-color: var(--wf-cat-5);
  --cat-soft: var(--wf-cat-5-soft);
}
.category--tone-6 {
  --cat-color: var(--wf-cat-6);
  --cat-soft: var(--wf-cat-6-soft);
}
.category--tone-7 {
  --cat-color: var(--wf-cat-7);
  --cat-soft: var(--wf-cat-7-soft);
}

@media (max-width: 900px) {
  .definitions__head {
    flex-wrap: wrap;
  }

  .definitions__search {
    width: 200px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .category__chevron {
    transition: none;
  }

  .category--skeleton {
    animation: none;
  }
}
</style>
