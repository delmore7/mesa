<script setup lang="ts">
import MIcon from "./MIcon.vue";

withDefaults(defineProps<{ title: string; description?: string; icon?: string }>(), {
  description: "",
  icon: "inbox",
});
</script>

<template>
  <div class="m-empty">
    <span class="m-empty__icon">
      <MIcon :name="icon" :size="30" :stroke-width="1.35" />
    </span>
    <h2>{{ title }}</h2>
    <p v-if="description">{{ description }}</p>
    <slot />
  </div>
</template>

<style scoped>
.m-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 42px 24px;
  text-align: center;
}

.m-empty__icon {
  display: grid;
  width: 62px;
  height: 62px;
  margin-bottom: 6px;
  place-items: center;
  border-radius: 20px;
  background: var(--m-surface-2);
  color: var(--m-text-4);
}

.m-empty h2 {
  color: var(--m-text);
  font-size: 15px;
  font-weight: 620;
}

.m-empty p {
  max-width: 280px;
  color: var(--m-text-3);
  font-size: 12.5px;
  line-height: 1.6;
}
</style>
