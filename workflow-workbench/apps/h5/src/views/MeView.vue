<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import {
  api,
  getApiBase,
  type DirectoryUser,
  type OrgUnitNode,
} from "@workflow/client";
import MAvatar from "../components/MAvatar.vue";
import MButton from "../components/MButton.vue";
import MIcon from "../components/MIcon.vue";
import MSheet from "../components/MSheet.vue";
import { isMock, logout, session } from "../stores/session.ts";

const apiBase = getApiBase();

const orgTree = ref<OrgUnitNode[]>([]);
const orgLoading = ref(false);
const orgError = ref("");
const expanded = ref<Set<string>>(new Set());
const selectedUnit = ref<OrgUnitNode | null>(null);
const members = ref<DirectoryUser[]>([]);
const membersLoading = ref(false);
const logoutOpen = ref(false);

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

const sessionState = computed(() =>
  session.authExpired ? "已过期" : session.identity ? "有效" : "未登录",
);

function toggleUnit(node: OrgUnitNode): void {
  const next = new Set(expanded.value);
  if (next.has(node.id)) next.delete(node.id);
  else next.add(node.id);
  expanded.value = next;
}

async function selectUnit(node: OrgUnitNode): Promise<void> {
  toggleUnit(node);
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
    if (orgTree.value[0]) {
      selectedUnit.value = orgTree.value[0];
      members.value = (await api.listUsersByOrgUnit(orgTree.value[0].id)).items;
    }
  } catch (reason) {
    orgError.value = reason instanceof Error ? reason.message : "无法加载组织架构";
  } finally {
    orgLoading.value = false;
  }
}

function confirmLogout(): void {
  logoutOpen.value = false;
  logout();
}

onMounted(() => void loadOrgTree());
</script>

<template>
  <div class="me">
    <header class="profile">
      <div class="profile__orb" aria-hidden="true"></div>
      <div class="profile__row">
        <MAvatar :name="session.identity?.name ?? '我'" :size="62" />
        <div class="profile__copy">
          <h1>{{ session.identity?.name ?? "未登录" }}</h1>
          <p>{{ session.identity?.email || "未提供邮箱" }}</p>
          <span class="profile__badge">{{ isMock ? "Mock 模式" : "在线" }}</span>
        </div>
      </div>
      <p v-if="session.identity?.orgUnits.length" class="profile__orgs">
        {{ session.identity.orgUnits.map((unit) => unit.name).join(" · ") }}
      </p>
    </header>

    <main class="m-page m-page--tabbar">
      <section v-if="session.identity" class="m-card info-card">
        <dl class="info-list">
          <div>
            <dt>租户</dt>
            <dd class="m-mono">{{ session.identity.tenantId }}</dd>
          </div>
          <div>
            <dt>身份来源</dt>
            <dd>{{ session.identity.provider }}</dd>
          </div>
          <div>
            <dt>角色</dt>
            <dd class="info-list__tags">
              <span v-for="role in session.identity.roles" :key="role.id" class="m-chip">
                {{ role.name }}
              </span>
              <span v-if="!session.identity.roles.length" class="m-muted">未分配角色</span>
            </dd>
          </div>
          <div>
            <dt>组织</dt>
            <dd class="info-list__tags">
              <span v-for="unit in session.identity.orgUnits" :key="unit.id" class="m-chip">
                {{ unit.name }}
              </span>
              <span v-if="!session.identity.orgUnits.length" class="m-muted">未归属部门</span>
            </dd>
          </div>
        </dl>
      </section>

      <section class="m-card org-card" data-testid="org-tree-panel">
        <header class="section-head">
          <div>
            <h2>组织架构</h2>
            <p>按部门查看通讯录成员</p>
          </div>
          <span class="m-chip">{{ orgTree.length }} 个根部门</span>
        </header>

        <p v-if="orgLoading" class="org-state">正在加载组织架构…</p>
        <p v-else-if="orgError" class="org-state org-state--error">{{ orgError }}</p>
        <template v-else-if="orgTree.length">
          <ul class="org-tree">
            <li v-for="{ node, depth } in treeRows" :key="node.id">
              <button
                type="button"
                class="org-node m-press"
                :class="{ 'org-node--active': selectedUnit?.id === node.id }"
                :style="{ paddingLeft: `${10 + depth * 16}px` }"
                @click="selectUnit(node)"
              >
                <span class="org-node__chevron">
                  <MIcon
                    v-if="node.children?.length"
                    :name="expanded.has(node.id) ? 'chevron-down' : 'chevron-right'"
                    :size="14"
                  />
                </span>
                <span class="org-node__name">{{ node.name }}</span>
                <span v-if="node.children?.length" class="org-node__count">
                  {{ node.children.length }}
                </span>
              </button>
            </li>
          </ul>

          <div class="org-members">
            <div class="org-members__head">
              <strong>{{ selectedUnit?.name ?? "选择部门" }}</strong>
              <span>{{ members.length }} 人</span>
            </div>
            <p v-if="membersLoading" class="org-state">加载中…</p>
            <p v-else-if="!members.length" class="org-state">该部门暂无成员。</p>
            <ul v-else class="member-list">
              <li v-for="member in members" :key="member.id">
                <MAvatar :name="member.name" :size="34" />
                <span class="member-copy">
                  <strong>{{ member.name }}</strong>
                  <small>{{ member.email || member.username || member.id }}</small>
                </span>
              </li>
            </ul>
          </div>
        </template>
        <p v-else class="org-state">暂无组织架构数据。</p>
      </section>

      <section class="m-card connection-card">
        <header class="section-head">
          <div>
            <h2>连接</h2>
            <p>令牌仅保存在本机浏览器</p>
          </div>
        </header>
        <dl class="info-list">
          <div>
            <dt>API 地址</dt>
            <dd class="m-mono">{{ apiBase }}</dd>
          </div>
          <div>
            <dt>令牌</dt>
            <dd>{{ session.token ? "已保存" : "未设置" }}</dd>
          </div>
          <div>
            <dt>会话状态</dt>
            <dd>{{ sessionState }}</dd>
          </div>
          <div>
            <dt>运行模式</dt>
            <dd>{{ isMock ? "Mock 数据" : "实时接口" }}</dd>
          </div>
        </dl>
        <div class="connection-card__actions">
          <MButton variant="danger" block @click="logoutOpen = true">
            <MIcon name="logout" :size="17" />
            退出登录
          </MButton>
        </div>
      </section>

      <p class="me-footnote">
        权限由服务端判定；本页仅展示当前身份。访问令牌不会写入 URL 或日志。
      </p>
      <p class="me-version">Workflow 移动审批 · H5</p>
    </main>

    <MSheet
      :open="logoutOpen"
      title="退出登录"
      subtitle="退出后需要重新输入访问令牌"
      @update:open="(value) => (logoutOpen = value)"
    >
      <p class="logout-copy">
        本机保存的令牌会被清除，未提交的表单内容将丢失。确定退出当前账号吗？
      </p>
      <template #footer>
        <MButton variant="plain" @click="logoutOpen = false">取消</MButton>
        <MButton variant="danger" @click="confirmLogout">退出登录</MButton>
      </template>
    </MSheet>
  </div>
</template>

<style scoped>
.me {
  min-height: 100dvh;
  background: var(--m-bg);
}

.profile {
  position: relative;
  overflow: hidden;
  padding: calc(24px + var(--m-safe-top)) 20px 24px;
  border-radius: 0 0 26px 26px;
  background:
    radial-gradient(circle at 92% 0%, rgba(51, 92, 255, 0.46), transparent 48%),
    linear-gradient(160deg, #101a33 0%, #17264a 64%, #1a2f5e 100%);
  color: #fff;
}

.profile__orb {
  position: absolute;
  right: -70px;
  bottom: -120px;
  width: 240px;
  height: 240px;
  border-radius: 50%;
  background: radial-gradient(circle, rgba(86, 125, 255, 0.3), transparent 68%);
}

.profile__row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 15px;
}

.profile__copy {
  min-width: 0;
}

.profile__copy h1 {
  font-size: 22px;
  font-weight: 670;
  letter-spacing: -0.03em;
}

.profile__copy p {
  margin-top: 2px;
  color: rgba(214, 223, 255, 0.66);
  font-size: 12.5px;
}

.profile__badge {
  display: inline-flex;
  margin-top: 7px;
  padding: 2px 9px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: var(--m-radius-pill);
  background: rgba(255, 255, 255, 0.12);
  color: rgba(255, 255, 255, 0.86);
  font-size: 10.5px;
  font-weight: 550;
}

.profile__orgs {
  position: relative;
  margin-top: 16px;
  color: rgba(214, 223, 255, 0.58);
  font-size: 11.5px;
}

.m-page {
  margin-top: -10px;
}

.info-card,
.connection-card {
  padding: 4px 14px;
}

.section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 13px 0 11px;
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

.info-list {
  display: flex;
  flex-direction: column;
  margin: 0;
}

.info-list > div {
  display: grid;
  grid-template-columns: 88px minmax(0, 1fr);
  gap: 12px;
  padding: 11px 0;
  border-bottom: 1px solid var(--m-border);
}

.info-list > div:last-child {
  border-bottom: 0;
}

.info-list dt {
  color: var(--m-text-3);
  font-size: 12.5px;
}

.info-list dd {
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
  color: var(--m-text-2);
  font-size: 13px;
}

.info-list__tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.org-card {
  overflow: hidden;
}

.org-card .section-head {
  padding: 13px 14px 11px;
}

.org-tree {
  padding: 5px 6px;
}

.org-node {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 5px;
  min-height: 42px;
  padding-right: 10px;
  border-radius: var(--m-radius-sm);
  color: var(--m-text-2);
  font-size: 13.5px;
  text-align: left;
}

.org-node--active {
  background: var(--m-accent-soft);
  color: var(--m-accent-strong);
  font-weight: 600;
}

.org-node__chevron {
  display: inline-flex;
  width: 16px;
  flex: none;
  justify-content: center;
  color: var(--m-text-4);
}

.org-node__name {
  overflow: hidden;
  flex: 1;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.org-node__count {
  flex: none;
  color: var(--m-text-4);
  font-size: 10.5px;
}

.org-members {
  margin-top: 2px;
  padding: 12px 14px 14px;
  border-top: 1px solid var(--m-border);
  background: var(--m-surface-2);
}

.org-members__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.org-members__head strong {
  color: var(--m-text);
  font-size: 13px;
  font-weight: 620;
}

.org-members__head span {
  color: var(--m-text-3);
  font-size: 11.5px;
}

.member-list {
  display: flex;
  flex-direction: column;
}

.member-list li {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 0;
  border-bottom: 1px solid rgba(230, 234, 241, 0.7);
}

.member-list li:last-child {
  border-bottom: 0;
}

.member-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 1px;
}

.member-copy strong {
  color: var(--m-text);
  font-size: 13px;
  font-weight: 600;
}

.member-copy small {
  overflow: hidden;
  color: var(--m-text-3);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.org-state {
  padding: 16px 14px;
  color: var(--m-text-3);
  font-size: 12.5px;
  text-align: center;
}

.org-state--error {
  color: var(--m-danger-strong);
  text-align: left;
}

.connection-card__actions {
  padding: 4px 0 14px;
}

.me-footnote {
  padding: 0 6px;
  color: var(--m-text-4);
  font-size: 11.5px;
  line-height: 1.6;
  text-align: center;
}

.me-version {
  color: var(--m-text-4);
  font-size: 10.5px;
  text-align: center;
}

.logout-copy {
  padding: 4px 0 2px;
  color: var(--m-text-3);
  font-size: 13px;
  line-height: 1.6;
}
</style>
