<script setup lang="ts">
import { onBeforeUnmount, watch } from "vue";
import MIcon from "./MIcon.vue";

const props = withDefaults(
  defineProps<{
    open: boolean;
    title?: string;
    subtitle?: string;
    closable?: boolean;
    maskClosable?: boolean;
  }>(),
  { title: "", subtitle: "", closable: true, maskClosable: true },
);

const emit = defineEmits<{ (event: "update:open", value: boolean): void }>();

function close(): void {
  emit("update:open", false);
}

function onMask(): void {
  if (props.maskClosable) close();
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape" && props.open) close();
}

watch(
  () => props.open,
  (open) => {
    document.body.style.overflow = open ? "hidden" : "";
    if (open) window.addEventListener("keydown", onKeydown);
    else window.removeEventListener("keydown", onKeydown);
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  document.body.style.overflow = "";
  window.removeEventListener("keydown", onKeydown);
});
</script>

<template>
  <Teleport to="body">
    <Transition name="m-sheet">
      <div v-if="open" class="m-sheet" role="dialog" aria-modal="true" :aria-label="title || undefined">
        <div class="m-sheet__mask" @click="onMask" />
        <section class="m-sheet__panel">
          <div class="m-sheet__handle" aria-hidden="true" />
          <header v-if="title || $slots.header" class="m-sheet__head">
            <slot name="header">
              <div class="m-sheet__title-wrap">
                <h2 class="m-sheet__title">{{ title }}</h2>
                <p v-if="subtitle" class="m-sheet__subtitle">{{ subtitle }}</p>
              </div>
            </slot>
            <button
              v-if="closable"
              type="button"
              class="m-sheet__close"
              aria-label="关闭"
              @click="close"
            >
              <MIcon name="close" :size="18" />
            </button>
          </header>

          <div class="m-sheet__body">
            <slot />
          </div>

          <footer v-if="$slots.footer" class="m-sheet__footer">
            <slot name="footer" />
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.m-sheet {
  position: fixed;
  z-index: 100;
  inset: 0;
  display: flex;
  align-items: flex-end;
  justify-content: center;
}

.m-sheet__mask {
  position: absolute;
  inset: 0;
  background: rgba(16, 26, 51, 0.46);
  backdrop-filter: blur(2px);
}

.m-sheet__panel {
  position: relative;
  display: flex;
  overflow: hidden;
  width: 100%;
  max-width: 560px;
  max-height: 88dvh;
  flex-direction: column;
  padding-bottom: var(--m-safe-bottom);
  border-radius: 20px 20px 0 0;
  background: var(--m-surface);
  box-shadow: 0 -12px 40px rgba(16, 26, 51, 0.18);
}

.m-sheet__handle {
  width: 36px;
  height: 4px;
  flex: none;
  margin: 8px auto 2px;
  border-radius: var(--m-radius-pill);
  background: var(--m-border-strong);
}

.m-sheet__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 20px 6px;
}

.m-sheet__title-wrap {
  min-width: 0;
}

.m-sheet__title {
  color: var(--m-text);
  font-size: 17px;
  font-weight: 650;
  letter-spacing: -0.02em;
}

.m-sheet__subtitle {
  margin-top: 3px;
  color: var(--m-text-3);
  font-size: 12.5px;
  line-height: 1.5;
}

.m-sheet__close {
  display: grid;
  width: 32px;
  height: 32px;
  flex: none;
  place-items: center;
  border-radius: 50%;
  background: var(--m-surface-2);
  color: var(--m-text-3);
}

.m-sheet__body {
  overflow-y: auto;
  padding: 8px 20px 16px;
  -webkit-overflow-scrolling: touch;
}

.m-sheet__footer {
  display: flex;
  flex: none;
  gap: 10px;
  padding: 10px 20px 14px;
  border-top: 1px solid var(--m-border);
  background: var(--m-surface);
}

.m-sheet__footer :deep(.m-btn) {
  flex: 1;
}

.m-sheet-enter-active,
.m-sheet-leave-active {
  transition: opacity 0.22s ease;
}

.m-sheet-enter-active .m-sheet__panel,
.m-sheet-leave-active .m-sheet__panel {
  transition: transform 0.26s cubic-bezier(0.32, 0.72, 0, 1);
}

.m-sheet-enter-from,
.m-sheet-leave-to {
  opacity: 0;
}

.m-sheet-enter-from .m-sheet__panel,
.m-sheet-leave-to .m-sheet__panel {
  transform: translateY(100%);
}
</style>
