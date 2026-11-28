<script setup lang="ts">
import MIcon from "./MIcon.vue";

withDefaults(
  defineProps<{
    title: string;
    subtitle?: string;
    back?: boolean;
    border?: boolean;
  }>(),
  { subtitle: "", back: false, border: true },
);

const emit = defineEmits<{ (event: "back"): void }>();
</script>

<template>
  <header class="m-navbar" :class="{ 'm-navbar--border': border }">
    <div class="m-navbar__side m-navbar__side--left">
      <button
        v-if="back"
        type="button"
        class="m-navbar__back m-press"
        aria-label="返回"
        @click="emit('back')"
      >
        <MIcon name="arrow-left" :size="21" />
      </button>
      <slot name="left" />
    </div>

    <div class="m-navbar__title-wrap">
      <h1 class="m-navbar__title">{{ title }}</h1>
      <p v-if="subtitle" class="m-navbar__subtitle">{{ subtitle }}</p>
    </div>

    <div class="m-navbar__side m-navbar__side--right">
      <slot name="right" />
    </div>
  </header>
</template>

<style scoped>
.m-navbar {
  position: sticky;
  z-index: 30;
  top: 0;
  display: grid;
  min-height: calc(var(--m-navbar-height) + var(--m-safe-top));
  grid-template-columns: 64px minmax(0, 1fr) 64px;
  align-items: center;
  gap: 4px;
  padding-top: var(--m-safe-top);
  background: rgba(255, 255, 255, 0.94);
  backdrop-filter: blur(14px);
}

.m-navbar--border {
  border-bottom: 1px solid rgba(230, 234, 241, 0.9);
}

.m-navbar__side {
  display: flex;
  align-items: center;
  min-width: 0;
}

.m-navbar__side--right {
  justify-content: flex-end;
}

.m-navbar__back {
  display: grid;
  width: 40px;
  height: 40px;
  margin-left: 6px;
  place-items: center;
  border-radius: 50%;
  color: var(--m-text);
}

.m-navbar__back:active {
  background: var(--m-surface-2);
}

.m-navbar__title-wrap {
  min-width: 0;
  text-align: center;
}

.m-navbar__title {
  overflow: hidden;
  color: var(--m-text);
  font-size: 17px;
  font-weight: 650;
  letter-spacing: -0.02em;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.m-navbar__subtitle {
  overflow: hidden;
  margin-top: 1px;
  color: var(--m-text-3);
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.m-navbar__side :deep(.m-navbar__action) {
  display: inline-flex;
  min-width: 40px;
  height: 40px;
  align-items: center;
  justify-content: center;
  gap: 4px;
  margin-right: 6px;
  padding: 0 8px;
  border-radius: var(--m-radius-sm);
  color: var(--m-text-2);
  font-size: 14px;
  font-weight: 550;
}
</style>
