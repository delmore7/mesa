<script setup lang="ts">
import AppIcon from "./AppIcon.vue";

withDefaults(
  defineProps<{ title: string; description?: string; icon?: string }>(),
  { description: "", icon: "inbox" },
);
</script>

<template>
  <div class="empty-state">
    <span class="empty-state__icon">
      <AppIcon :name="icon" :size="22" />
    </span>
    <p class="empty-state__title">{{ title }}</p>
    <p v-if="description" class="empty-state__description">{{ description }}</p>
    <slot />
  </div>
</template>

<style scoped>
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 240px;
  padding: 32px 20px;
  text-align: center;
}

.empty-state__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 46px;
  height: 46px;
  margin-bottom: 12px;
  border-radius: 12px;
  background: var(--wf-surface-2);
  color: var(--wf-text-3);
}

.empty-state__title {
  color: var(--wf-text);
  font-size: 14px;
  font-weight: 600;
}

.empty-state__description {
  max-width: 320px;
  margin-top: 4px;
  color: var(--wf-text-3);
  font-size: 12.5px;
}
</style>
