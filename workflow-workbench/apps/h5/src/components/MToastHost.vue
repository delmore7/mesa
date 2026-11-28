<script setup lang="ts">
import MIcon from "./MIcon.vue";
import { dismissToast, toasts } from "../composables/useToast.ts";

function iconName(tone: string): string {
  if (tone === "success") return "check";
  if (tone === "error") return "alert-circle";
  return "bell";
}
</script>

<template>
  <Teleport to="body">
    <div class="m-toasts" aria-live="polite" aria-atomic="false">
      <TransitionGroup name="m-toast">
        <div
          v-for="toast in toasts"
          :key="toast.id"
          class="m-toast"
          :class="`m-toast--${toast.tone}`"
          role="status"
          @click="dismissToast(toast.id)"
        >
          <span class="m-toast__icon">
            <MIcon :name="iconName(toast.tone)" :size="16" />
          </span>
          <div class="m-toast__copy">
            <strong>{{ toast.title }}</strong>
            <p v-if="toast.message">{{ toast.message }}</p>
          </div>
        </div>
      </TransitionGroup>
    </div>
  </Teleport>
</template>

<style scoped>
.m-toasts {
  position: fixed;
  z-index: 120;
  top: calc(var(--m-safe-top) + 12px);
  right: 0;
  left: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 0 16px;
  pointer-events: none;
}

.m-toast {
  display: flex;
  width: min(100%, 420px);
  align-items: flex-start;
  gap: 9px;
  padding: 11px 14px;
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 14px;
  background: rgba(23, 32, 51, 0.94);
  box-shadow: var(--m-shadow-float);
  color: #fff;
  pointer-events: auto;
  backdrop-filter: blur(10px);
}

.m-toast__icon {
  display: grid;
  width: 22px;
  height: 22px;
  flex: none;
  place-items: center;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.14);
}

.m-toast--success .m-toast__icon {
  background: rgba(45, 190, 130, 0.24);
  color: #8ff0c4;
}

.m-toast--error .m-toast__icon {
  background: rgba(240, 68, 56, 0.24);
  color: #ffb3ad;
}

.m-toast--info .m-toast__icon {
  background: rgba(51, 92, 255, 0.28);
  color: #b9c8ff;
}

.m-toast__copy {
  min-width: 0;
}

.m-toast__copy strong {
  display: block;
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.4;
}

.m-toast__copy p {
  margin-top: 2px;
  color: rgba(255, 255, 255, 0.72);
  font-size: 12px;
  line-height: 1.5;
}

.m-toast-enter-active,
.m-toast-leave-active {
  transition: opacity 0.2s ease, transform 0.2s ease;
}

.m-toast-enter-from,
.m-toast-leave-to {
  opacity: 0;
  transform: translateY(-8px);
}
</style>
