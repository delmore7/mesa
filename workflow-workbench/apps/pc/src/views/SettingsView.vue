<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import {
  api,
  formatDateTime,
  getApiBase,
  type DelegationRule,
  type DirectoryUser,
  type OrgUnitNode,
} from "@workflow/client";
import { isMock, logout, session } from "../stores/session.ts";

const apiBase = getApiBase();
const orgTree = ref<OrgUnitNode[]>([]);
const orgLoading = ref(false);
const orgError = ref("");
const expanded = ref<Set<string>>(new Set());
const selectedUnit = ref<OrgUnitNode | null>(null);
const members = ref<DirectoryUser[]>([]);
const membersLoading = ref(false);

const delegations = ref<DelegationRule[]>([]);
const delegationLoading = ref(false);
const delegationError = ref("");
const delegationBusy = ref(false);
const delegationAgent = ref("");
const delegationStart = ref("");
const delegationEnd = ref("");

interface TreeRow {
  node: OrgUnitNode;
  depth: number;
}

const treeRows = computed<TreeRow[]>(() => {
  const rows: TreeRow[] = [];
  const walk = (nodes: OrgUnitNode[], depth: number): void => {
    for (const node of nodes) {
      rows.push({ node, depth });
      if (expanded.value.has(node.id)) walk(node.children ?? [], depth + 1);
    }
  };
  walk(orgTree.value, 0);
  return rows;
});

function toggleUnit(node: OrgUnitNode): void {
  const next = new Set(expanded.value);
  if (next.has(node.id)) next.delete(node.id);
  else next.add(node.id);
  expanded.value = next;
}

async function selectUnit(node: OrgUnitNode): Promise<void> {
  selectedUnit.value = node;
  membersLoading.value = true;
  orgError.value = "";
  try {
    members.value = (await api.listUsersByOrgUnit(node.id)).items;
  } catch (reason) {
    members.value = [];
    orgError.value = reason instanceof Error ? reason.message : "无法加载部门成员";
  } finally {
    membersLoading.value = false;
  }
}

async function loadOrgTree(): Promise<void> {
  orgLoading.value = true;
  orgError.value = "";
  try {
    orgTree.value = (await api.getOrgUnitTree()).items;
    expanded.value = new Set(orgTree.value.map((node) => node.id));
    if (orgTree.value[0]) await selectUnit(orgTree.value[0]);
  } catch (reason) {
    orgError.value = reason instanceof Error ? reason.message : "无法加载组织架构";
  } finally {
    orgLoading.value = false;
  }
}

onMounted(() => {
  void loadOrgTree();
  void loadDelegations();
});

async function loadDelegations(): Promise<void> {
  if (delegationLoading.value) return;
  delegationLoading.value = true;
  delegationError.value = "";
  try {
    delegations.value = await api.listMyDelegations();
  } catch (reason) {
    delegationError.value = reason instanceof Error ? reason.message : "委托规则加载失败";
  } finally {
    delegationLoading.value = false;
  }
}

async function createDelegation(): Promise<void> {
  if (delegationBusy.value) return;
  const agentId = delegationAgent.value.trim();
  if (!agentId || !delegationStart.value || !delegationEnd.value) {
    delegationError.value = "请填写代理人 ID 与起止时间。";
    return;
  }
  delegationBusy.value = true;
  delegationError.value = "";
  try {
    await api.createMyDelegation({
      agentId,
      startAt: new Date(delegationStart.value).toISOString(),
      endAt: new Date(delegationEnd.value).toISOString(),
    });
    delegationAgent.value = "";
    delegationStart.value = "";
    delegationEnd.value = "";
    await loadDelegations();
  } catch (reason) {
    delegationError.value = reason instanceof Error ? reason.message : "委托规则创建失败";
  } finally {
    delegationBusy.value = false;
  }
}

async function removeDelegation(rule: DelegationRule): Promise<void> {
  if (delegationBusy.value) return;
  if (!window.confirm("删除该委托规则？")) return;
  delegationBusy.value = true;
  try {
    await api.deleteMyDelegation(rule.id);
    await loadDelegations();
  } catch (reason) {
    delegationError.value = reason instanceof Error ? reason.message : "委托规则删除失败";
  } finally {
    delegationBusy.value = false;
  }
}

function signOut(): void {
  logout();
  window.location.assign("/");
}
</script>

<template>
  <section class="settings">
    <header class="settings__head">
      <p class="settings__eyebrow">账户</p>
      <h1>设置</h1>
      <p class="settings__lead">查看当前身份、租户与集成状态。</p>
    </header>

    <article v-if="session.identity" class="panel">
      <div class="panel__head">
        <div class="panel__avatar" aria-hidden="true">{{ session.identity.name.slice(0, 1) }}</div>
        <div>
          <h2>{{ session.identity.name }}</h2>
          <p>{{ session.identity.email || "未提供邮箱" }}</p>
        </div>
        <span class="badge">{{ isMock ? "Mock 模式" : "在线" }}</span>
      </div>

      <dl class="panel__rows">
        <div>
          <dt>租户</dt>
          <dd><code>{{ session.identity.tenantId }}</code></dd>
        </div>
        <div>
          <dt>身份来源</dt>
          <dd>{{ session.identity.provider }}</dd>
        </div>
        <div>
          <dt>角色</dt>
          <dd class="tags">
            <span v-for="role in session.identity.roles" :key="role.id" class="tag">
              {{ role.name }}
            </span>
          </dd>
        </div>
        <div>
          <dt>组织</dt>
          <dd class="tags">
            <span v-for="unit in session.identity.orgUnits" :key="unit.id" class="tag tag--muted">
              {{ unit.name }}
            </span>
          </dd>
        </div>
      </dl>
    </article>

    <article class="panel org-panel" data-testid="org-tree-panel">
      <div class="panel__head panel__head--plain">
        <div>
          <h2 class="panel__title">组织架构</h2>
          <p class="panel__sub">按部门查看通讯录成员。</p>
        </div>
        <span class="badge">{{ orgTree.length }} 个根部门</span>
      </div>
      <p v-if="orgError" class="org-error">{{ orgError }}</p>
      <p v-else-if="orgLoading" class="hint">正在加载组织架构…</p>
      <div v-else class="org-layout">
        <ul class="org-tree">
          <li v-for="{ node, depth } in treeRows" :key="node.id">
            <button
              type="button"
              :class="['org-node', { 'is-active': selectedUnit?.id === node.id }]"
              :style="{ paddingLeft: `${8 + depth * 16}px` }"
              @click="selectUnit(node)"
            >
              <span
                v-if="node.children?.length"
                class="org-node__chevron"
                @click.stop="toggleUnit(node)"
              >{{ expanded.has(node.id) ? "▾" : "▸" }}</span>
              <span v-else class="org-node__chevron org-node__chevron--empty" />
              <span class="org-node__name">{{ node.name }}</span>
              <span class="org-node__count">{{ node.children?.length ?? 0 }}</span>
            </button>
          </li>
        </ul>
        <div class="org-members">
          <div class="org-members__head">
            <strong>{{ selectedUnit?.name ?? "选择部门" }}</strong>
            <span>{{ members.length }} 人</span>
          </div>
          <p v-if="membersLoading" class="hint">加载中…</p>
          <p v-else-if="members.length === 0" class="hint">该部门暂无成员。</p>
          <ul v-else class="member-list">
            <li v-for="member in members" :key="member.id">
              <span class="member-avatar">{{ member.name.slice(0, 1) }}</span>
              <div class="member-copy">
                <strong>{{ member.name }}</strong>
                <span>{{ member.email || member.username || member.id }}</span>
              </div>
              <span v-for="role in (member.roles ?? []).slice(0, 2)" :key="role.id" class="tag tag--muted">
                {{ role.name }}
              </span>
            </li>
          </ul>
        </div>
      </div>
    </article>

    <article class="panel" data-testid="delegation-panel">
      <div class="panel__head panel__head--plain">
        <div>
          <h2 class="panel__title">代理委托</h2>
          <p class="panel__sub">休假期间，你的审批任务创建时自动转给代理人。</p>
        </div>
      </div>
      <div v-if="delegations.length" class="delegation-list">
        <div v-for="rule in delegations" :key="rule.id" class="delegation-row">
          <span class="delegation-row__range">
            {{ formatDateTime(rule.startAt) }} ~ {{ formatDateTime(rule.endAt) }}
          </span>
          <span class="delegation-row__agent mono">{{ rule.agentId }}</span>
          <button
            type="button"
            class="btn btn--sm btn--danger"
            :disabled="delegationBusy"
            @click="removeDelegation(rule)"
          >
            删除
          </button>
        </div>
      </div>
      <p v-else class="hint">暂无生效的委托规则。</p>
      <div class="delegation-form">
        <input v-model="delegationAgent" class="input input--compact" placeholder="代理人用户 ID" aria-label="代理人用户 ID" />
        <input v-model="delegationStart" class="input input--compact" type="datetime-local" aria-label="生效开始" />
        <input v-model="delegationEnd" class="input input--compact" type="datetime-local" aria-label="生效结束" />
        <button
          type="button"
          class="btn btn--sm btn--primary"
          :disabled="delegationBusy"
          data-testid="delegation-create"
          @click="createDelegation"
        >
          新增委托
        </button>
      </div>
      <span v-if="delegationError" class="delegation-error">{{ delegationError }}</span>
    </article>

    <article class="panel">
      <h2 class="panel__title">连接</h2>
      <dl class="panel__rows">
        <div>
          <dt>API 地址</dt>
          <dd><code>{{ apiBase }}</code></dd>
        </div>
        <div>
          <dt>令牌</dt>
          <dd>{{ session.token ? "已保存（仅保存在本地浏览器）" : "未设置" }}</dd>
        </div>
        <div>
          <dt>会话状态</dt>
          <dd>{{ session.authExpired ? "已过期" : session.identity ? "有效" : "未登录" }}</dd>
        </div>
        <div>
          <dt>页面加载于</dt>
          <dd>{{ formatDateTime(new Date().toISOString()) }}</dd>
        </div>
      </dl>
      <div class="panel__actions">
        <button type="button" class="btn btn--ghost" @click="signOut">退出登录</button>
      </div>
    </article>

    <p class="settings__note">
      权限由服务端判定；本页仅展示当前身份。访问令牌不会写入 URL 或日志。
    </p>
  </section>
</template>

<style scoped>
.settings {
  display: flex;
  max-width: 760px;
  flex-direction: column;
  gap: 18px;
}

.settings__eyebrow {
  color: var(--wf-text-4);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.settings__head h1 {
  margin-top: 4px;
  font-size: 24px;
  font-weight: 650;
  letter-spacing: -0.02em;
}

.settings__lead {
  margin-top: 6px;
  color: var(--wf-text-3);
  font-size: 13px;
}

.panel {
  padding: 20px;
  border: 1px solid var(--wf-line);
  border-radius: var(--wf-radius-lg);
  background: var(--wf-surface);
}

.panel__head {
  display: flex;
  align-items: center;
  gap: 12px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--wf-line-soft);
}

.panel__avatar {
  display: grid;
  width: 42px;
  height: 42px;
  place-items: center;
  border-radius: 12px;
  background: var(--wf-accent);
  color: #fff;
  font-size: 17px;
  font-weight: 650;
}

.panel__head h2 {
  font-size: 15px;
  font-weight: 620;
}

.panel__head p {
  margin-top: 2px;
  color: var(--wf-text-3);
  font-size: 12px;
}

.panel__head .badge {
  margin-left: auto;
}

.badge {
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--wf-accent-soft);
  color: var(--wf-accent-strong);
  font-size: 10.5px;
  font-weight: 600;
}

.panel__title {
  margin-bottom: 14px;
  font-size: 14px;
  font-weight: 620;
}

.panel__rows {
  display: flex;
  flex-direction: column;
}

.panel__rows > div {
  display: grid;
  grid-template-columns: 120px minmax(0, 1fr);
  gap: 14px;
  padding: 11px 0;
  border-bottom: 1px solid var(--wf-line-soft);
}

.panel__rows > div:last-child {
  border-bottom: 0;
}

.panel__rows dt {
  color: var(--wf-text-3);
  font-size: 12px;
}

.panel__rows dd {
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--wf-text-2);
  font-size: 12.5px;
}

.panel__rows code {
  font-family: var(--wf-font-mono);
  font-size: 11.5px;
}

.tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.tag {
  padding: 3px 8px;
  border-radius: 6px;
  background: var(--wf-accent-soft);
  color: var(--wf-accent-strong);
  font-size: 11px;
}

.tag--muted {
  background: var(--wf-surface-2);
  color: var(--wf-text-2);
}

.panel__actions {
  display: flex;
  justify-content: flex-end;
  margin-top: 16px;
}

.settings__note {
  color: var(--wf-text-4);
  font-size: 11.5px;
  line-height: 1.6;
}

@media (max-width: 640px) {
  .panel__rows > div {
    grid-template-columns: 90px minmax(0, 1fr);
  }
}
.panel__head--plain {
  align-items: flex-start;
  padding-bottom: 12px;
}

.panel__sub {
  margin-top: 2px;
  color: var(--wf-text-3);
  font-size: 12px;
}

.org-layout {
  display: grid;
  gap: 16px;
  grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.1fr);
}

.org-tree {
  margin: 0;
  padding: 4px 0;
  list-style: none;
}

.org-node {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 6px;
  padding-top: 6px;
  padding-right: 8px;
  padding-bottom: 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--wf-text-1);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.org-node:hover {
  background: var(--wf-bg);
}

.org-node.is-active {
  background: var(--wf-accent-soft);
  color: var(--wf-accent-strong);
}

.org-node__chevron {
  width: 12px;
  flex: none;
  color: var(--wf-text-3);
  font-size: 10px;
}

.org-node__chevron--empty {
  display: inline-block;
}

.org-node__name {
  overflow: hidden;
  flex: 1;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.org-node__count {
  color: var(--wf-text-4);
  font-size: 10px;
}

.org-members {
  min-width: 0;
  border-left: 1px solid var(--wf-line-soft);
  padding-left: 16px;
}

.org-members__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 8px;
  font-size: 12px;
}

.org-members__head span {
  color: var(--wf-text-3);
  font-size: 11px;
}

.member-list {
  display: flex;
  margin: 0;
  padding: 0;
  flex-direction: column;
  list-style: none;
}

.member-list li {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 0;
  border-top: 1px solid var(--wf-line-soft);
}

.member-avatar {
  display: grid;
  width: 26px;
  height: 26px;
  flex: none;
  place-items: center;
  border-radius: 50%;
  background: var(--wf-bg);
  color: var(--wf-text-2);
  font-size: 11px;
  font-weight: 600;
}

.member-copy {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 1px;
}

.member-copy strong {
  font-size: 12px;
  font-weight: 600;
}

.member-copy span {
  overflow: hidden;
  color: var(--wf-text-3);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.org-error {
  padding: 8px 10px;
  border-radius: 6px;
  background: #fff0f0;
  color: #b42318;
  font-size: 12px;
}

@media (max-width: 700px) {
  .org-layout {
    grid-template-columns: 1fr;
  }

  .org-members {
    border-top: 1px solid var(--wf-line-soft);
    border-left: 0;
    padding-top: 12px;
    padding-left: 0;
  }
}
.delegation-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 10px;
}

.delegation-row {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 11px;
}

.delegation-row__range {
  color: var(--wf-text-2);
}

.delegation-row__agent {
  margin-left: auto;
}

.delegation-form {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}

.delegation-error {
  display: block;
  margin-top: 6px;
  color: var(--wf-danger, #c0392b);
  font-size: 10.5px;
}
</style>
