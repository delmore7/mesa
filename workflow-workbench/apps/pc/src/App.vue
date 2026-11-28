<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import AppHeader from "./components/AppHeader.vue";
import AppSidebar from "./components/AppSidebar.vue";
import AuthGate from "./components/AuthGate.vue";
import ToastHost from "./components/ToastHost.vue";
import { bootstrap, session, setToken } from "./stores/session.ts";
import { setApiBase } from "@workflow/client";

const embed = new URLSearchParams(window.location.search).get("embed") === "1";
const embedWaiting = ref(embed);
const embedError = ref("");
let embedTimer: ReturnType<typeof setTimeout> | null = null;

// 嵌入握手来源门禁：VITE_EMBED_ALLOWED_ORIGINS 配置（逗号分隔）后，
// 仅白名单 origin 的父页可投递 workflow:configure（token 注入通道）。
// 未配置时保持兼容（任意父页可配），但回信永远发往 event.origin 而非 "*"。
const embedAllowedOrigins = (import.meta.env.VITE_EMBED_ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((origin: string) => origin.trim())
  .filter(Boolean);
let embedWarned = false;

function embedOriginAllowed(origin: string): boolean {
  if (embedAllowedOrigins.length === 0) {
    if (!embedWarned) {
      embedWarned = true;
      console.warn(
        "[workflow] 嵌入模式未配置 VITE_EMBED_ALLOWED_ORIGINS 白名单：任意父页均可注入 token。" +
          "生产部署必须配置（见 README Embedding 节）。",
      );
    }
    return true;
  }
  return embedAllowedOrigins.includes(origin);
}

function parentReplyTarget(event: MessageEvent): string {
  // 回信只发往实际来源 origin；referrer 可解析时 embed-ready 也定向发送。
  return event.origin || new URL(document.referrer, window.location.href).origin || "*";
}

async function onEmbedMessage(event: MessageEvent): Promise<void> {
  if (!embed || event.source !== window.parent) return;
  if (!embedOriginAllowed(event.origin)) return;
  const data = event.data as { type?: string; token?: string; apiBase?: string } | null;
  if (data?.type !== "workflow:configure") return;
  if (typeof data.apiBase === "string" && data.apiBase.trim()) {
    setApiBase(data.apiBase);
  }
  if (typeof data.token !== "string" || !data.token.trim()) {
    embedError.value = "嵌入方未提供有效 Token";
    embedWaiting.value = false;
    return;
  }
  if (embedTimer) clearTimeout(embedTimer);
  embedWaiting.value = false;
  embedError.value = "";
  await setToken(data.token);
  if (session.identity && !session.authExpired) {
    window.parent.postMessage({ type: "workflow:ready" }, parentReplyTarget(event));
  } else {
    window.parent.postMessage(
      { type: "workflow:error", message: session.error || "嵌入 Token 无效或已过期" },
      parentReplyTarget(event),
    );
  }
}
const showShell = computed(() => Boolean(session.identity));
const showAuth = computed(
  () => session.ready && (!session.identity || session.authExpired),
);
const h5Url = (import.meta.env.VITE_H5_URL ?? "").trim();

onMounted(() => {
  if (!embed) {
    void bootstrap();
    return;
  }
  window.addEventListener("message", onEmbedMessage);
  let referrerOrigin = "*";
  try {
    referrerOrigin = new URL(document.referrer, window.location.href).origin || "*";
  } catch {
    // referrer 不可解析：退回 "*"
  }
  window.parent.postMessage({ type: "workflow:embed-ready" }, referrerOrigin);
  embedTimer = setTimeout(() => {
    if (embedWaiting.value) {
      embedWaiting.value = false;
      embedError.value = "等待嵌入方配置超时";
    }
  }, 8000);
});
onBeforeUnmount(() => {
  window.removeEventListener("message", onEmbedMessage);
  if (embedTimer) clearTimeout(embedTimer);
});
</script>

<template>
  <div v-if="!session.ready || embedWaiting" class="boot" data-testid="embed-boot">
    <span class="boot__mark" aria-hidden="true"><span></span><span></span><span></span><span></span></span>
    <p v-if="embedWaiting">等待嵌入方配置<span class="boot__dots">…</span></p>
    <p v-else>正在加载工作台<span class="boot__dots">…</span></p>
  </div>

  <div v-else-if="embed && embedError" class="embed-error" data-testid="embed-error">
    <strong>无法嵌入</strong>
    <p>{{ embedError }}</p>
  </div>

  <div v-else-if="embed && (!session.identity || session.authExpired)" class="embed-error" data-testid="embed-auth-error">
    <strong>嵌入 Token 无效</strong>
    <p>请由宿主页面重新下发 workflow:configure。</p>
  </div>

  <div v-else class="app-shell" :class="{ 'app-shell--embed': embed }">
    <AppSidebar v-if="showShell && !embed" />
    <div class="app-main">
      <AppHeader v-if="showShell && !embed" />
      <main class="app-content">
        <RouterView v-if="showShell" />
      </main>
    </div>
  </div>

  <div v-if="!embed && showShell" class="mobile-gate" role="dialog" aria-label="移动端提示">
    <span class="mobile-gate__mark" aria-hidden="true"><span></span><span></span><span></span><span></span></span>
    <strong>这是桌面工作台</strong>
    <p>手机与平板请使用独立的移动端入口，体验针对触控与窄屏设计的审批界面。</p>
    <a v-if="h5Url" class="mobile-gate__link" :href="h5Url">打开移动版本</a>
    <span v-else class="mobile-gate__hint">移动端地址由部署方提供。</span>
  </div>

  <AuthGate v-if="showAuth && !embed" />
  <ToastHost />
</template>

<style scoped>
.boot {
  display: flex;
  min-height: 100dvh;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  background: var(--wf-bg);
  color: var(--wf-text-3);
  font-size: 12px;
}

.boot__mark {
  display: grid;
  width: 34px;
  height: 34px;
  grid-template-columns: 1fr 1fr;
  gap: 3px;
  padding: 6px;
  border-radius: 9px;
  background: var(--wf-text);
  animation: boot-pulse 1.6s ease-in-out infinite;
}

.boot__mark span {
  border-radius: 2px;
  background: #fff;
}

.boot__mark span:nth-child(2),
.boot__mark span:nth-child(3) {
  opacity: 0.38;
}

.boot__dots {
  display: inline-block;
  width: 12px;
  overflow: hidden;
  vertical-align: bottom;
  animation: boot-dots 1.4s steps(4, end) infinite;
}

@keyframes boot-pulse {
  50% {
    transform: translateY(-2px);
    opacity: 0.82;
  }
}

@keyframes boot-dots {
  from {
    width: 0;
  }
  to {
    width: 12px;
  }
}

.app-shell {
  display: flex;
  min-height: 100vh;
}

.app-shell--embed .app-content {
  padding: 16px;
}

.embed-error {
  display: flex;
  min-height: 220px;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
  color: var(--wf-text-2);
}

.embed-error strong {
  color: var(--wf-danger);
}

.app-main {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
}

.app-content {
  width: 100%;
  max-width: 1280px;
  margin: 0 auto;
  padding: 26px clamp(20px, 3vw, 34px) 48px;
}

@media (max-width: 900px) {
  .app-content {
    padding: 16px 14px 40px;
  }
}

.mobile-gate {
  display: none;
}

@media (max-width: 640px), (pointer: coarse) and (max-width: 1024px) {
  .mobile-gate {
    position: fixed;
    z-index: 200;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    padding: 32px 28px calc(32px + env(safe-area-inset-bottom));
    background: var(--wf-bg);
    text-align: center;
  }

  .mobile-gate__mark {
    display: grid;
    width: 46px;
    height: 46px;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
    padding: 8px;
    border-radius: 12px;
    background: var(--wf-text);
  }

  .mobile-gate__mark span {
    border-radius: 3px;
    background: #fff;
  }

  .mobile-gate__mark span:nth-child(2),
  .mobile-gate__mark span:nth-child(3) {
    opacity: 0.38;
  }

  .mobile-gate strong {
    font-size: 17px;
  }

  .mobile-gate p {
    max-width: 320px;
    color: var(--wf-text-3);
    font-size: 13px;
    line-height: 1.6;
  }

  .mobile-gate__link {
    margin-top: 4px;
    padding: 11px 22px;
    border-radius: 10px;
    background: var(--wf-accent);
    color: #fff;
    font-size: 14px;
    font-weight: 600;
  }

  .mobile-gate__hint {
    color: var(--wf-text-3);
    font-size: 12px;
  }
}
</style>
