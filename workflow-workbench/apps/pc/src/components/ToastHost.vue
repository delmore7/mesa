<script setup lang="ts">
import AppIcon from "./AppIcon.vue";
import { dismissToast, toasts } from "../composables/useToast.ts";
</script>

<template>
  <div class="toast-host" aria-live="polite" aria-atomic="false">
    <TransitionGroup name="toast">
      <div
        v-for="toast in toasts"
        :key="toast.id"
        class="toast"
        :class="`toast--${toast.tone}`"
        role="status"
      >
        <span class="toast__icon">
          <AppIcon :name="toast.tone === 'success' ? 'check' : toast.tone === 'error' ? 'warning' : 'spark'" :size="16" />
        </span>
        <div class="toast__body">
          <p class="toast__title">{{ toast.title }}</p>
          <p v-if="toast.message" class="toast__message">{{ toast.message }}</p>
        </div>
        <button type="button" class="toast__close" aria-label="关闭提示" @click="dismissToast(toast.id)">
          <AppIcon name="close" :size="14" />
        </button>
      </div>
    </TransitionGroup>
  </div>
</template>

<style scoped>
.toast-host {
  position: fixed;
  z-index: 90;
  top: 20px;
  right: 24px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(360px, calc(100vw - 32px));
  pointer-events: none;
}

.toast {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 12px;
  border: 1px solid var(--wf-border);
  border-radius: 10px;
  background: var(--wf-surface);
  box-shadow: 0 12px 36px rgba(23, 32, 51, 0.14);
  pointer-events: auto;
}

.toast__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex: none;
  border-radius: 7px;
  background: var(--wf-accent-soft);
  color: var(--wf-accent);
}

.toast--success .toast__icon {
  background: var(--wf-green-soft);
  color: var(--wf-green);
}

.toast--error .toast__icon {
  background: var(--wf-danger-soft);
  color: var(--wf-danger);
}

.toast__body {
  min-width: 0;
  flex: 1;
}

.toast__title {
  color: var(--wf-text);
  font-size: 12.5px;
  font-weight: 600;
}

.toast__message {
  margin-top: 1px;
  color: var(--wf-text-2);
  font-size: 12px;
}

.toast__close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--wf-text-3);
  cursor: pointer;
}

.toast-enter-active,
.toast-leave-active {
  transition: opacity 0.2s ease, transform 0.2s ease;
}

.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}

@media (max-width: 900px) {
  .toast-host {
    top: 12px;
    right: 50%;
    transform: translateX(50%);
  }
}
</style>
