<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import {
  api,
  categoryTone,
  flattenCategory,
  formatRelative,
  groupByCategory,
  type CategoryGroup,
  type DefinitionSummary,
} from "@workflow/client";
import MEmpty from "../components/MEmpty.vue";
import MError from "../components/MError.vue";
import MIcon from "../components/MIcon.vue";

const router = useRouter();

const definitions = ref<DefinitionSummary[]>([]);
const loading = ref(true);
const error = ref("");
const search = ref("");
/** Expanded category paths. Collapsed by default: the list is a directory. */
const expanded = ref<Set<string>>(new Set());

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

const searching = computed(() => search.value.trim().length > 0);

const groups = computed(() => groupByCategory(filtered.value));

/** A search auto-opens every group so matches are never hidden. */
function isOpen(group: CategoryGroup): boolean {
  return searching.value || expanded.value.has(group.path);
}

function toggle(group: CategoryGroup): void {
  const next = new Set(expanded.value);
  if (next.has(group.path)) next.delete(group.path);
  else next.add(group.path);
  expanded.value = next;
}

const rowsOf = flattenCategory;

function start(definition: DefinitionSummary): void {
  if (!definition.latestPublishedVersion) return;
  void router.push({ name: "start", params: { key: definition.key } });
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = "";
  try {
    definitions.value = await api.listAllDefinitions();
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "无法加载流程模板。";
  } finally {
    loading.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="definitions">
    <header class="catalog-head">
      <div class="catalog-head__row">
        <div>
          <p class="catalog-head__eyebrow">流程中心</p>
          <h1>发起审批</h1>
        </div>
        <button type="button" class="icon-btn m-press" aria-label="刷新" @click="load">
          <MIcon name="refresh" :size="19" />
        </button>
      </div>
      <p class="catalog-head__lead">按业务大类查找流程，或搜索名称直接定位。</p>

      <label class="search">
        <MIcon name="search" :size="17" />
        <input
          v-model="search"
          type="search"
          class="search__input"
          placeholder="搜索流程名称或分类"
          aria-label="搜索流程模板"
        />
      </label>
    </header>

    <main class="m-page m-page--tabbar">
      <div v-if="loading" class="cat-list" aria-label="正在加载">
        <div v-for="index in 4" :key="index" class="m-skeleton cat-skeleton" />
      </div>

      <MError v-else-if="error" title="流程模板加载失败" :message="error" @retry="load" />

      <MEmpty
        v-else-if="!groups.length"
        :title="searching ? '没有匹配的流程' : '还没有已发布的流程'"
        :description="
          searching ? '换个关键词试试，或清空搜索。' : '在设计器中发布流程版本后，会出现在这里。'
        "
        icon="definitions"
      />

      <div v-else class="cat-list">
        <section
          v-for="group in groups"
          :key="group.path"
          class="cat"
          :class="`cat--tone-${categoryTone(group.path)}`"
        >
          <button
            type="button"
            class="cat__head m-press"
            :aria-expanded="isOpen(group)"
            @click="toggle(group)"
          >
            <span class="cat__mark" aria-hidden="true">{{ group.name.slice(0, 1) }}</span>
            <span class="cat__name">{{ group.name }}</span>
            <span class="cat__count">{{ group.count }}</span>
            <span class="cat__sign" aria-hidden="true">{{ isOpen(group) ? "−" : "+" }}</span>
          </button>

          <div v-show="isOpen(group)" class="cat__body">
            <template v-for="row in rowsOf(group)" :key="row.key">
              <p v-if="row.kind === 'subhead'" class="cat__sub">{{ row.group.name }}</p>
              <button
                v-else
                type="button"
                class="cat__flow m-press"
                :class="{ 'cat__flow--off': !row.definition.latestPublishedVersion }"
                :disabled="!row.definition.latestPublishedVersion"
                @click="start(row.definition)"
              >
                <span class="cat__flow-body">
                  <span class="cat__flow-title">{{ row.definition.name }}</span>
                  <span class="cat__flow-meta">
                    <template v-if="row.definition.latestPublishedVersion">
                      v{{ row.definition.latestPublishedVersion }} ·
                      {{ formatRelative(row.definition.updatedAt) }}更新
                    </template>
                    <template v-else>尚未发布，暂不可发起</template>
                  </span>
                </span>
                <MIcon name="chevron-right" :size="17" class="cat__flow-chevron" />
              </button>
            </template>
          </div>
        </section>
      </div>

      <p v-if="!loading && !error && groups.length" class="catalog-foot">
        <MIcon name="lock" :size="12" />
        仅展示已发布版本，提交后字段权限由服务端决定
      </p>
    </main>
  </div>
</template>

<style scoped>
.definitions {
  min-height: 100dvh;
  background: var(--m-bg);
}

.catalog-head {
  padding: calc(18px + var(--m-safe-top)) 18px 16px;
  border-bottom: 1px solid var(--m-border);
  background: var(--m-surface);
}

.catalog-head__row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.catalog-head__eyebrow {
  color: var(--m-text-3);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.1em;
}

.catalog-head h1 {
  margin-top: 3px;
  color: var(--m-text);
  font-size: 25px;
  font-weight: 680;
  letter-spacing: -0.035em;
}

.catalog-head__lead {
  margin-top: 5px;
  color: var(--m-text-3);
  font-size: 12.5px;
  line-height: 1.55;
}

.icon-btn {
  display: grid;
  width: 42px;
  height: 42px;
  flex: none;
  place-items: center;
  border-radius: 50%;
  background: var(--m-surface-2);
  color: var(--m-text-2);
}

.search {
  display: flex;
  height: 42px;
  align-items: center;
  gap: 8px;
  margin-top: 14px;
  padding: 0 13px;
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
  font-size: 14px;
}

.cat-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.cat-skeleton {
  height: 56px;
  border-radius: var(--m-radius);
}

.cat {
  overflow: hidden;
  border: 1px solid var(--m-border);
  border-radius: var(--m-radius);
  background: var(--m-surface);
}

.cat__head {
  display: flex;
  width: 100%;
  min-height: 56px;
  align-items: center;
  gap: 11px;
  padding: 10px 14px;
  border: none;
  background: none;
  text-align: left;
}

.cat__mark {
  display: grid;
  width: 30px;
  height: 30px;
  flex: none;
  place-items: center;
  border-radius: 9px;
  background: var(--cat-soft);
  color: var(--cat-color);
  font-size: 13px;
  font-weight: 660;
}

.cat__name {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  color: var(--m-text);
  font-size: 15.5px;
  font-weight: 620;
  letter-spacing: -0.01em;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cat__count {
  flex: none;
  padding: 1px 8px;
  border-radius: var(--m-radius-pill);
  background: var(--cat-soft);
  color: var(--cat-color);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}

.cat__sign {
  flex: none;
  width: 22px;
  color: var(--m-text-3);
  font-size: 19px;
  line-height: 1;
  text-align: center;
}

.cat__body {
  padding: 0 14px 8px;
  border-top: 1px solid var(--m-border);
}

.cat__sub {
  margin: 10px 0 2px;
  color: var(--m-text-3);
  font-size: 11.5px;
  font-weight: 600;
}

.cat__flow {
  display: flex;
  width: 100%;
  min-height: 52px;
  align-items: center;
  gap: 10px;
  padding: 9px 0;
  border: none;
  border-bottom: 1px solid var(--m-border);
  background: none;
  text-align: left;
}

.cat__body .cat__flow:last-of-type {
  border-bottom: none;
}

.cat__flow-body {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 3px;
}

.cat__flow-title {
  display: flex;
  align-items: baseline;
  gap: 7px;
  color: var(--m-text);
  font-size: 14.5px;
  font-weight: 560;
}

.cat__flow-meta {
  color: var(--m-text-3);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}

.cat__flow--off {
  opacity: 0.6;
}

.cat__flow--off .cat__flow-meta {
  color: var(--m-amber);
}

.cat__flow-chevron {
  flex: none;
  color: var(--m-text-4);
}

.catalog-foot {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 6px 0 2px;
  color: var(--m-text-4);
  font-size: 11px;
}

/* Eight category slots; the index comes from the category name hash. */
.cat--tone-0 {
  --cat-color: var(--m-cat-0);
  --cat-soft: var(--m-cat-0-soft);
}
.cat--tone-1 {
  --cat-color: var(--m-cat-1);
  --cat-soft: var(--m-cat-1-soft);
}
.cat--tone-2 {
  --cat-color: var(--m-cat-2);
  --cat-soft: var(--m-cat-2-soft);
}
.cat--tone-3 {
  --cat-color: var(--m-cat-3);
  --cat-soft: var(--m-cat-3-soft);
}
.cat--tone-4 {
  --cat-color: var(--m-cat-4);
  --cat-soft: var(--m-cat-4-soft);
}
.cat--tone-5 {
  --cat-color: var(--m-cat-5);
  --cat-soft: var(--m-cat-5-soft);
}
.cat--tone-6 {
  --cat-color: var(--m-cat-6);
  --cat-soft: var(--m-cat-6-soft);
}
.cat--tone-7 {
  --cat-color: var(--m-cat-7);
  --cat-soft: var(--m-cat-7-soft);
}
</style>
