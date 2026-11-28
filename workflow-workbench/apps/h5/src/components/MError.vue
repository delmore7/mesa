<script setup lang="ts">
import MButton from "./MButton.vue";

withDefaults(defineProps<{ title?: string; message: string }>(), {
  title: "加载失败",
});

const emit = defineEmits<{ (event: "retry"): void }>();
</script>

<template>
  <div class="m-error" role="alert">
    <strong>{{ title }}</strong>
    <p>{{ message }}</p>
    <MButton variant="ghost" size="sm" @click="emit('retry')">重试</MButton>
  </div>
</template>

<style scoped>
.m-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
  padding: 28px 20px;
  border: 1px dashed var(--m-border-strong);
  border-radius: var(--m-radius-lg);
  background: var(--m-surface);
  text-align: center;
}

.m-error strong {
  color: var(--m-danger-strong);
  font-size: 14px;
}

.m-error p {
  max-width: 300px;
  color: var(--m-text-3);
  font-size: 12.5px;
  line-height: 1.55;
}

.m-error .m-btn {
  margin-top: 4px;
}
</style>
