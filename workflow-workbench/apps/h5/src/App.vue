<script setup lang="ts">
import { computed, onMounted, watch } from "vue";
import { useRoute } from "vue-router";
import MTabBar from "./components/MTabBar.vue";
import MToastHost from "./components/MToastHost.vue";
import LoginView from "./views/LoginView.vue";
import { bootstrap, session } from "./stores/session.ts";
import { refreshSummary } from "./stores/workbench.ts";

const route = useRoute();
const showTabbar = computed(
  () => Boolean(session.identity) && route.meta.tabbar !== false,
);

onMounted(() => {
  void bootstrap();
});

watch(
  () => session.identity?.subject,
  (subject) => {
    if (subject) void refreshSummary();
  },
  { immediate: true },
);
</script>

<template>
  <div v-if="!session.ready" class="h5-boot" aria-label="正在加载">
    <span class="h5-boot__mark" aria-hidden="true">
      <span></span><span></span><span></span><span></span>
    </span>
    <p>正在加载审批工作台</p>
  </div>

  <LoginView v-else-if="!session.identity || session.authExpired" />

  <div v-else class="h5-app" :class="{ 'h5-app--tabbar': showTabbar }">
    <RouterView />
    <MTabBar v-if="showTabbar" />
  </div>

  <MToastHost />
</template>

<style scoped>
.h5-boot {
  display: flex;
  min-height: 100dvh;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  background: var(--m-navy);
  color: rgba(255, 255, 255, 0.6);
  font-size: 13px;
}

.h5-boot__mark {
  display: grid;
  width: 46px;
  height: 46px;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 8px;
  border-radius: 13px;
  background: #fff;
  animation: h5-boot-pulse 1.6s ease-in-out infinite;
}

.h5-boot__mark span {
  border-radius: 2px;
  background: var(--m-accent);
}

.h5-boot__mark span:nth-child(2),
.h5-boot__mark span:nth-child(3) {
  opacity: 0.42;
}

@keyframes h5-boot-pulse {
  50% {
    opacity: 0.78;
    transform: translateY(-2px);
  }
}

.h5-app {
  min-height: 100dvh;
  max-width: 560px;
  margin: 0 auto;
  background: var(--m-bg);
  box-shadow: 0 0 0 1px rgba(23, 32, 51, 0.05);
}
</style>
