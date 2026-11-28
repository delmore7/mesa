<script setup lang="ts">
import { computed } from "vue";
import { useRoute } from "vue-router";
import AppIcon from "./AppIcon.vue";
import UserAvatar from "./UserAvatar.vue";
import { isMock, logout, session } from "../stores/session.ts";

const route = useRoute();

const canAdmin = computed(
  () =>
    !isMock &&
    Boolean(session.identity?.roles.some((role) => ["tenant_admin", "admin"].includes(role.code))),
);

const navItems = computed(() => [
  { label: "工作台", icon: "workbench", to: "/workbench/todo", match: ["/workbench", "/instances"] },
  { label: "发起流程", icon: "definitions", to: "/definitions", match: ["/definitions"] },
  ...(canAdmin.value
    ? [{ label: "管理控制台", icon: "settings", to: "/admin", match: ["/admin"] }]
    : []),
  { label: "设置", icon: "settings", to: "/settings", match: ["/settings"] },
]);

const primaryRole = computed(
  () => session.identity?.roles.find((role) => role.type === "business")?.name ?? "成员",
);
const orgName = computed(() => session.identity?.orgUnits[0]?.name ?? "未分配组织");

function isActive(match: string[]): boolean {
  return match.some((prefix) => route.path.startsWith(prefix));
}
</script>

<template>
  <aside class="sidebar">
    <RouterLink class="sidebar__brand" to="/workbench/todo" aria-label="Workflow 工作台">
      <span class="brand-mark" aria-hidden="true">
        <span></span><span></span><span></span><span></span>
      </span>
      <span class="sidebar__brand-text">
        <strong>Workflow</strong>
        <small>Approval Workbench</small>
      </span>
    </RouterLink>

    <nav class="sidebar__nav" aria-label="主导航">
      <p class="sidebar__section-label">工作空间</p>
      <RouterLink
        v-for="item in navItems"
        :key="item.to"
        :to="item.to"
        class="sidebar__link"
        :class="{ 'sidebar__link--active': isActive(item.match) }"
      >
        <AppIcon :name="item.icon" :size="17" />
        <span>{{ item.label }}</span>
      </RouterLink>
    </nav>

    <div class="sidebar__spacer"></div>

    <div class="sidebar__tip">
      <span class="sidebar__tip-icon"><AppIcon name="lock" :size="15" /></span>
      <div>
        <p>服务端最终校验</p>
        <span>字段权限与流程状态由 workflow-server 决定。</span>
      </div>
    </div>

    <div class="sidebar__user">
      <UserAvatar :name="session.identity?.name ?? ''" :size="32" />
      <div class="sidebar__user-info">
        <strong>{{ session.identity?.name }}</strong>
        <span>{{ primaryRole }} · {{ orgName }}</span>
      </div>
      <button type="button" class="icon-btn sidebar__logout" title="退出登录" @click="logout">
        <AppIcon name="logout" :size="16" />
      </button>
    </div>
  </aside>
</template>

<style scoped>
.sidebar {
  display: flex;
  width: var(--wf-sidebar-width);
  height: 100vh;
  flex: none;
  flex-direction: column;
  padding: 20px 14px 16px;
  border-right: 1px solid var(--wf-border);
  background: var(--wf-surface);
  position: sticky;
  top: 0;
}

.sidebar__brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 8px 22px;
}

.brand-mark {
  display: grid;
  width: 30px;
  height: 30px;
  flex: none;
  grid-template-columns: 1fr 1fr;
  gap: 3px;
  padding: 5px;
  border-radius: 8px;
  background: var(--wf-text);
}

.brand-mark span {
  border-radius: 2px;
  background: #fff;
}

.brand-mark span:nth-child(2),
.brand-mark span:nth-child(3) {
  opacity: 0.38;
}

.sidebar__brand-text {
  display: flex;
  min-width: 0;
  flex-direction: column;
  line-height: 1.25;
}

.sidebar__brand-text strong {
  color: var(--wf-text);
  font-size: 14px;
  font-weight: 650;
  letter-spacing: -0.02em;
}

.sidebar__brand-text small {
  color: var(--wf-text-3);
  font-size: 9.5px;
  letter-spacing: 0.045em;
  text-transform: uppercase;
}

.sidebar__nav {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sidebar__section-label {
  padding: 8px 10px 8px;
  color: var(--wf-text-3);
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.sidebar__link {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 7px;
  color: var(--wf-text-2);
  font-size: 13px;
  font-weight: 500;
  transition: background 0.15s ease, color 0.15s ease;
}

.sidebar__link:hover {
  background: var(--wf-surface-2);
  color: var(--wf-text);
}

.sidebar__link--active {
  background: var(--wf-accent-soft);
  color: var(--wf-accent-strong);
}

.sidebar__link--active:hover {
  background: var(--wf-accent-soft);
  color: var(--wf-accent-strong);
}

.sidebar__spacer {
  flex: 1;
}

.sidebar__tip {
  display: flex;
  gap: 9px;
  margin: 0 2px 14px;
  padding: 11px;
  border: 1px solid var(--wf-border);
  border-radius: 9px;
  background: var(--wf-bg-elevated);
}

.sidebar__tip-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  flex: none;
  border-radius: 7px;
  background: var(--wf-surface-3);
  color: var(--wf-text-3);
}

.sidebar__tip p {
  color: var(--wf-text-2);
  font-size: 11px;
  font-weight: 600;
}

.sidebar__tip span {
  display: block;
  margin-top: 2px;
  color: var(--wf-text-3);
  font-size: 10px;
  line-height: 1.55;
}

.sidebar__user {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 10px 8px 2px;
  border-top: 1px solid var(--wf-border);
}

.sidebar__user-info {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  line-height: 1.35;
}

.sidebar__user-info strong {
  overflow: hidden;
  color: var(--wf-text);
  font-size: 12px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar__user-info span {
  overflow: hidden;
  color: var(--wf-text-3);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sidebar__logout {
  width: 28px;
  height: 28px;
  flex: none;
}

@media (max-width: 900px) {
  .sidebar {
    display: none;
  }
}
</style>
