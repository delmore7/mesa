<script setup lang="ts">
import AppIcon from "./AppIcon.vue";

withDefaults(
  defineProps<{ title?: string; message?: string; retryLabel?: string }>(),
  {
    title: "加载失败",
    message: "请检查网络后重试。",
    retryLabel: "重新加载",
  },
);

const emit = defineEmits<{ (event: "retry"): void }>();
</script>

<template>
  <div class="error-state" role="alert">
    <span class="error-state__icon"><AppIcon name="alert-circle" :size="20" /></span>
    <div class="error-state__body">
      <p class="error-state__title">{{ title }}</p>
      <p class="error-state__message">{{ message }}</p>
    </div>
    <button type="button" class="btn btn--sm" @click="emit('retry')">
      <AppIcon name="refresh" :size="14" />
      {{ retryLabel }}
    </button>
  </div>
</template>

<style scoped>
.error-state {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 16px;
  border: 1px solid rgba(217, 72, 72, 0.2);
  border-radius: var(--wf-radius);
  background: var(--wf-danger-soft);
}

.error-state__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  flex: none;
  border-radius: 9px;
  background: #fff;
  color: var(--wf-danger);
}

.error-state__body {
  min-width: 0;
  flex: 1;
}

.error-state__title {
  color: var(--wf-danger-strong);
  font-size: 13px;
  font-weight: 600;
}

.error-state__message {
  margin-top: 1px;
  color: #8f4b4b;
  font-size: 12px;
}
</style>
