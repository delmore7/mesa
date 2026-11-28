<script setup lang="ts">
import { computed } from "vue";
import { useRoute } from "vue-router";
import NotificationBell from "./NotificationBell.vue";
import UserAvatar from "./UserAvatar.vue";
import { isMock, session } from "../stores/session.ts";

const route = useRoute();
const title = computed(() => (route.meta.title as string | undefined) ?? "工作台");
const isDetail = computed(() => route.path.startsWith("/instances/"));
</script>

<template>
  <header class="header">
    <div class="header__title">
      <span class="header__mark" aria-hidden="true">
        <span></span><span></span><span></span><span></span>
      </span>
      <div class="header__title-text">
        <span class="header__eyebrow">{{ isDetail ? "审批中心" : "工作空间" }}</span>
        <h1>{{ title }}</h1>
      </div>
    </div>

    <div class="header__actions">
      <span v-if="isMock" class="header__mock" title="数据来自 packages/client/fixtures">
        <span class="header__mock-dot"></span>
        演示数据
      </span>
      <NotificationBell />
      <div class="header__avatar">
        <UserAvatar :name="session.identity?.name ?? ''" :size="30" />
      </div>
    </div>
  </header>
</template>

<style scoped>
.header {
  position: sticky;
  z-index: 30;
  top: 0;
  display: flex;
  height: var(--wf-header-height);
  align-items: center;
  justify-content: space-between;
  padding: 0 clamp(20px, 3vw, 34px);
  border-bottom: 1px solid rgba(231, 234, 240, 0.9);
  background: rgba(244, 246, 248, 0.86);
  backdrop-filter: blur(12px);
}

.header__title {
  display: flex;
  align-items: center;
  gap: 10px;
}

.header__mark {
  display: none;
  width: 26px;
  height: 26px;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  padding: 5px;
  border-radius: 7px;
  background: var(--wf-text);
}

.header__mark span {
  border-radius: 1.5px;
  background: #fff;
}

.header__mark span:nth-child(2),
.header__mark span:nth-child(3) {
  opacity: 0.4;
}

.header__title-text {
  display: flex;
  flex-direction: column;
  line-height: 1.2;
}

.header__eyebrow {
  color: var(--wf-text-3);
  font-size: 9px;
  font-weight: 600;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.header__title h1 {
  margin-top: 2px;
  color: var(--wf-text);
  font-size: 14.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
}

.header__actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.header__mock {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--wf-border-strong);
  border-radius: 6px;
  background: var(--wf-surface);
  color: var(--wf-text-3);
  font-size: 10px;
  font-weight: 500;
}

.header__mock-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--wf-amber);
}

.header__bell {
  position: relative;
  border-color: var(--wf-border);
  background: var(--wf-surface);
}

.header__bell-dot {
  position: absolute;
  top: 8px;
  right: 8px;
  width: 5px;
  height: 5px;
  border: 1px solid var(--wf-surface);
  border-radius: 50%;
  background: var(--wf-danger);
}

.header__avatar {
  margin-left: 2px;
}

@media (max-width: 900px) {
  .header {
    height: 56px;
    padding: 0 16px;
  }

  .header__mark {
    display: grid;
  }

  .header__eyebrow {
    display: none;
  }

  .header__title h1 {
    margin-top: 0;
    font-size: 14px;
  }

  .header__bell {
    display: none;
  }

  .header__mock {
    height: 22px;
    font-size: 9.5px;
  }
}
</style>
