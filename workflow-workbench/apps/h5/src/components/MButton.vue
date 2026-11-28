<script setup lang="ts">
withDefaults(
  defineProps<{
    variant?: "primary" | "danger" | "ghost" | "soft" | "plain";
    size?: "md" | "sm" | "lg";
    block?: boolean;
    loading?: boolean;
    disabled?: boolean;
    type?: "button" | "submit";
  }>(),
  {
    variant: "plain",
    size: "md",
    block: false,
    loading: false,
    disabled: false,
    type: "button",
  },
);

const emit = defineEmits<{ (event: "click", value: MouseEvent): void }>();

function onClick(event: MouseEvent): void {
  emit("click", event);
}
</script>

<template>
  <button
    :type="type"
    class="m-btn m-press"
    :class="[`m-btn--${variant}`, `m-btn--${size}`, { 'm-btn--block': block, 'm-btn--loading': loading }]"
    :disabled="disabled || loading"
    @click="onClick"
  >
    <span v-if="loading" class="m-btn__spinner" aria-hidden="true"></span>
    <slot />
  </button>
</template>

<style scoped>
.m-btn {
  display: inline-flex;
  min-height: 44px;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 0 18px;
  border: 1px solid transparent;
  border-radius: var(--m-radius);
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
  transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
}

.m-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.m-btn--block {
  display: flex;
  width: 100%;
}

.m-btn--sm {
  min-height: 36px;
  padding: 0 13px;
  border-radius: var(--m-radius-sm);
  font-size: 13.5px;
}

.m-btn--lg {
  min-height: 50px;
  font-size: 16px;
  border-radius: 14px;
}

.m-btn--primary {
  background: var(--m-accent);
  color: #fff;
  box-shadow: 0 6px 16px rgba(51, 92, 255, 0.24);
}

.m-btn--primary:active {
  background: var(--m-accent-strong);
}

.m-btn--danger {
  border-color: rgba(217, 72, 72, 0.24);
  background: var(--m-danger-soft);
  color: var(--m-danger-strong);
}

.m-btn--danger:active {
  background: #fbe0e0;
}

.m-btn--ghost {
  border-color: var(--m-border-strong);
  background: var(--m-surface);
  color: var(--m-text-2);
}

.m-btn--soft {
  background: var(--m-accent-soft);
  color: var(--m-accent-strong);
}

.m-btn--plain {
  background: var(--m-surface-2);
  color: var(--m-text-2);
}

.m-btn__spinner {
  width: 14px;
  height: 14px;
  border: 1.6px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
  opacity: 0.75;
  animation: m-btn-spin 0.7s linear infinite;
}

@keyframes m-btn-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
