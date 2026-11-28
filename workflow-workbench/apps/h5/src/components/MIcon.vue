<script setup lang="ts">
withDefaults(defineProps<{ name: string; size?: number; strokeWidth?: number }>(), {
  size: 20,
  strokeWidth: 1.6,
});
</script>

<template>
  <svg
    class="m-icon"
    :width="size"
    :height="size"
    viewBox="0 0 20 20"
    fill="none"
    stroke="currentColor"
    :stroke-width="strokeWidth"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <template v-if="name === 'workbench'">
      <rect x="2.5" y="2.5" width="6" height="6" rx="1.6" />
      <rect x="11.5" y="2.5" width="6" height="6" rx="1.6" />
      <rect x="2.5" y="11.5" width="6" height="6" rx="1.6" />
      <rect x="11.5" y="11.5" width="6" height="6" rx="1.6" />
    </template>
    <template v-else-if="name === 'inbox'">
      <path d="M3 4.5h14v11H3z" />
      <path d="M3 11.5h4l1.4 2h3.2l1.4-2h4" />
    </template>
    <template v-else-if="name === 'send'">
      <path d="M17 3 3.5 8.3l5 1.8 1.8 5L17 3Z" />
      <path d="m8.5 10.1 3.3-3.3" />
    </template>
    <template v-else-if="name === 'cc'">
      <rect x="2.5" y="4.5" width="15" height="11" rx="2" />
      <path d="m3.5 6 6.5 4.5L16.5 6" />
    </template>
    <template v-else-if="name === 'done'">
      <circle cx="10" cy="10" r="7" />
      <path d="m6.8 10.2 2.1 2.1 4.4-4.5" />
    </template>
    <template v-else-if="name === 'definitions'">
      <path d="m10 2.5 7 3.6-7 3.6-7-3.6 7-3.6Z" />
      <path d="m3.5 10 6.5 3.4 6.5-3.4" />
      <path d="m3.5 13.8 6.5 3.4 6.5-3.4" />
    </template>
    <template v-else-if="name === 'user'">
      <circle cx="10" cy="7" r="3" />
      <path d="M4.5 16.5a5.8 5.8 0 0 1 11 0" />
    </template>
    <template v-else-if="name === 'search'">
      <circle cx="8.8" cy="8.8" r="5.4" />
      <path d="m12.8 12.8 4 4" />
    </template>
    <template v-else-if="name === 'chevron-right'">
      <path d="m7.5 4.5 5.3 5.5-5.3 5.5" />
    </template>
    <template v-else-if="name === 'chevron-down'">
      <path d="m4.8 7.5 5.2 5.2 5.2-5.2" />
    </template>
    <template v-else-if="name === 'arrow-left'">
      <path d="M16 10H4.5M9 5.5 4.5 10 9 14.5" />
    </template>
    <template v-else-if="name === 'bell'">
      <path d="M5.5 8.2a4.5 4.5 0 0 1 9 0c0 3.2 1.2 4.3 1.2 4.3H4.3s1.2-1.1 1.2-4.3Z" />
      <path d="M8.3 15a1.8 1.8 0 0 0 3.4 0" />
    </template>
    <template v-else-if="name === 'clock'">
      <circle cx="10" cy="10" r="7.2" />
      <path d="M10 6v4.3l2.8 1.7" />
    </template>
    <template v-else-if="name === 'warning'">
      <path d="M10 3.2 17.3 16H2.7L10 3.2Z" />
      <path d="M10 7.8v3.6M10 13.8v.2" />
    </template>
    <template v-else-if="name === 'close'">
      <path d="m5.5 5.5 9 9M14.5 5.5l-9 9" />
    </template>
    <template v-else-if="name === 'logout'">
      <path d="M8.5 3.5H4v13h4.5" />
      <path d="M12.5 6.8 16 10l-3.5 3.2M8 10h8" />
    </template>
    <template v-else-if="name === 'spark'">
      <path d="M10 2.8v3M10 14.2v3M2.8 10h3M14.2 10h3M4.9 4.9l2.1 2.1M13 13l2.1 2.1M15.1 4.9 13 7M7 13l-2.1 2.1" />
    </template>
    <template v-else-if="name === 'file'">
      <path d="M5 2.8h6l4 4v10.4H5z" />
      <path d="M11 2.8v4h4M7.5 10h5M7.5 13h5" />
    </template>
    <template v-else-if="name === 'paperclip'">
      <path d="m7.2 10.8 4.5-4.5a2.3 2.3 0 0 1 3.3 3.3l-5.4 5.4a3.5 3.5 0 0 1-5-5l5-5" />
    </template>
    <template v-else-if="name === 'refresh'">
      <path d="M16 7.5A6.5 6.5 0 1 0 16.2 12" />
      <path d="M16 3.5v4h-4" />
    </template>
    <template v-else-if="name === 'lock'">
      <rect x="4.5" y="8.5" width="11" height="8" rx="1.8" />
      <path d="M7 8.5V6.8a3 3 0 0 1 6 0v1.7" />
    </template>
    <template v-else-if="name === 'check'">
      <path d="m4.5 10.3 3.4 3.4 7.6-7.4" />
    </template>
    <template v-else-if="name === 'alert-circle'">
      <circle cx="10" cy="10" r="7.2" />
      <path d="M10 6.3v4.5M10 13.6v.2" />
    </template>
    <template v-else-if="name === 'more'">
      <circle cx="4.6" cy="10" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="10" cy="10" r="1.25" fill="currentColor" stroke="none" />
      <circle cx="15.4" cy="10" r="1.25" fill="currentColor" stroke="none" />
    </template>
    <template v-else-if="name === 'plus'">
      <path d="M10 4.5v11M4.5 10h11" />
    </template>
    <template v-else>
      <circle cx="10" cy="10" r="7" />
    </template>
  </svg>
</template>

<style scoped>
.m-icon {
  display: block;
  flex: none;
}
</style>
