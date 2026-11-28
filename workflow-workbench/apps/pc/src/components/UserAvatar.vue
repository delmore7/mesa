<script setup lang="ts">
import { computed } from "vue";
import { initials } from "@workflow/client";

const props = withDefaults(
  defineProps<{ name: string; src?: string | null; size?: number; square?: boolean }>(),
  { src: null, size: 30, square: false },
);

const palette = [
  { bg: "#e8efff", fg: "#3155c6" },
  { bg: "#e8f6ee", fg: "#1d7a52" },
  { bg: "#fdf1e2", fg: "#a06412" },
  { bg: "#f3ecff", fg: "#6b43b8" },
  { bg: "#fdecec", fg: "#b44a4a" },
  { bg: "#e6f5f8", fg: "#247385" },
];

const tone = computed(() => {
  let hash = 0;
  for (const char of props.name) hash = (hash * 31 + char.charCodeAt(0)) % 997;
  return palette[hash % palette.length] ?? palette[0]!;
});

const style = computed(() => ({
  width: `${props.size}px`,
  height: `${props.size}px`,
  background: tone.value.bg,
  color: tone.value.fg,
  borderRadius: props.square ? "8px" : "50%",
  fontSize: `${Math.max(10, Math.round(props.size * 0.34))}px`,
}));
</script>

<template>
  <span class="avatar" :style="style" :title="name">
    <img v-if="src" :src="src" :alt="name" />
    <template v-else>{{ initials(name) }}</template>
  </span>
</template>

<style scoped>
.avatar {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  font-weight: 600;
  letter-spacing: -0.03em;
  user-select: none;
}

.avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
</style>
