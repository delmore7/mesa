<script setup lang="ts">
import { computed } from "vue";
import { useRoute } from "vue-router";
import MIcon from "./MIcon.vue";
import { workbench } from "../stores/workbench.ts";

const route = useRoute();

const bucket = computed(() => String(route.params.bucket ?? ""));

const items = computed(() => [
  {
    key: "home",
    label: "工作台",
    icon: "workbench",
    to: "/home/todo",
    badge: workbench.summary?.todo ?? 0,
  },
  { key: "start", label: "发起", icon: "send", to: "/definitions", badge: 0 },
  {
    key: "messages",
    label: "消息",
    icon: "cc",
    to: "/home/cc",
    badge: workbench.summary?.ccUnread ?? 0,
  },
  { key: "me", label: "我的", icon: "user", to: "/me", badge: 0 },
]);

const activeKey = computed(() => {
  if (route.path.startsWith("/definitions") || route.path.startsWith("/start")) return "start";
  if (route.path.startsWith("/me")) return "me";
  if (route.path.startsWith("/home")) return bucket.value === "cc" ? "messages" : "home";
  return "home";
});

function badgeText(value: number): string {
  return value > 99 ? "99+" : String(value);
}
</script>

<template>
  <nav class="m-tabbar" aria-label="底部导航">
    <RouterLink
      v-for="item in items"
      :key="item.key"
      :to="item.to"
      class="m-tabbar__item m-press"
      :class="{ 'm-tabbar__item--active': activeKey === item.key }"
    >
      <span class="m-tabbar__icon">
        <MIcon :name="item.icon" :size="23" :stroke-width="activeKey === item.key ? 1.8 : 1.5" />
        <span v-if="item.badge > 0" class="m-tabbar__badge">{{ badgeText(item.badge) }}</span>
      </span>
      <span class="m-tabbar__label">{{ item.label }}</span>
    </RouterLink>
  </nav>
</template>

<style scoped>
.m-tabbar {
  position: fixed;
  z-index: 50;
  right: 0;
  bottom: 0;
  left: 0;
  display: flex;
  max-width: 560px;
  height: calc(var(--m-tabbar-height) + var(--m-safe-bottom));
  margin: 0 auto;
  padding: 5px 10px var(--m-safe-bottom);
  border-top: 1px solid var(--m-border);
  background: rgba(255, 255, 255, 0.96);
  backdrop-filter: blur(16px);
}

.m-tabbar__item {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  border-radius: 10px;
  color: var(--m-text-3);
}

.m-tabbar__item--active {
  color: var(--m-accent);
}

.m-tabbar__icon {
  position: relative;
  display: grid;
  place-items: center;
}

.m-tabbar__label {
  font-size: 10.5px;
  font-weight: 550;
  letter-spacing: 0.01em;
}

.m-tabbar__badge {
  position: absolute;
  top: -4px;
  left: 14px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border: 1.5px solid #fff;
  border-radius: var(--m-radius-pill);
  background: #f04438;
  color: #fff;
  font-size: 9px;
  font-weight: 650;
  line-height: 13px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}
</style>
