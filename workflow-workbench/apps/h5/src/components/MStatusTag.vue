<script setup lang="ts">
import { computed } from "vue";
import { statusLabel, statusTone } from "@workflow/client";

const props = withDefaults(defineProps<{ status: string; size?: "md" | "sm" }>(), {
  size: "md",
});

const label = computed(() => statusLabel(props.status));
const tone = computed(() => statusTone(props.status));
</script>

<template>
  <span class="m-status" :class="[`m-status--${tone}`, `m-status--${size}`]">{{ label }}</span>
</template>

<style scoped>
.m-status {
  display: inline-flex;
  align-items: center;
  padding: 0 8px;
  border-radius: var(--m-radius-pill);
  font-size: 11.5px;
  font-weight: 600;
  line-height: 22px;
  white-space: nowrap;
}

.m-status--sm {
  padding: 0 6px;
  font-size: 10.5px;
  line-height: 19px;
}

.m-status--blue {
  background: var(--m-accent-soft);
  color: var(--m-accent-strong);
}

.m-status--green {
  background: var(--m-green-soft);
  color: var(--m-green);
}

.m-status--amber {
  background: var(--m-amber-soft);
  color: var(--m-amber);
}

.m-status--red {
  background: var(--m-danger-soft);
  color: var(--m-danger-strong);
}

.m-status--gray {
  background: var(--m-surface-3);
  color: var(--m-text-3);
}
</style>
