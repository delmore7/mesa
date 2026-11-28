<script setup lang="ts">
import { computed } from "vue";
import { initials } from "@workflow/client";

const props = withDefaults(
  defineProps<{ name: string; size?: number; src?: string | null; square?: boolean }>(),
  { size: 40, src: null, square: false },
);

const tones = [
  { bg: "#e8edff", fg: "#335cff" },
  { bg: "#e8f6ef", fg: "#16845b" },
  { bg: "#fdf3df", fg: "#a8690b" },
  { bg: "#f2edff", fg: "#6d4bc4" },
  { bg: "#fdeeee", fg: "#c14a4a" },
  { bg: "#e8f4f9", fg: "#20748f" },
];

const tone = computed(() => {
  let hash = 0;
  for (const char of props.name) hash = (hash * 31 + char.charCodeAt(0)) % 997;
  return tones[hash % tones.length]!;
});

const label = computed(() => initials(props.name));
const style = computed(() => ({
  width: `${props.size}px`,
  height: `${props.size}px`,
  background: props.src ? "#eef1f6" : tone.value.bg,
  color: tone.value.fg,
  fontSize: `${Math.max(11, Math.round(props.size * 0.36))}px`,
  borderRadius: props.square ? `${Math.round(props.size * 0.28)}px` : "50%",
}));
</script>

<template>
  <span class="m-avatar" :style="style" aria-hidden="true">
    <img v-if="src" :src="src" alt="" />
    <template v-else>{{ label }}</template>
  </span>
</template>

<style scoped>
.m-avatar {
  display: inline-grid;
  flex: none;
  place-items: center;
  overflow: hidden;
  font-weight: 650;
  letter-spacing: 0.02em;
  user-select: none;
}

.m-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
</style>
