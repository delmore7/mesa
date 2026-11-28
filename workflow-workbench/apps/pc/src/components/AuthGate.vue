<script setup lang="ts">
import { computed, ref } from "vue";
import { api } from "@workflow/client";
import AppIcon from "./AppIcon.vue";
import { isMock, session, setToken, useDemoToken } from "../stores/session.ts";

const tokenInput = ref("");
const submitting = ref(false);
const devLogging = ref(false);

const headline = computed(() => (session.authExpired ? "登录已过期" : "进入审批工作台"));
const description = computed(() =>
  session.authExpired
    ? "当前令牌已失效。粘贴新的访问令牌后继续处理待办，已打开的页面状态不会写入 URL。"
    : "使用 workflow-server 签发的 Bearer Token 登录。前端仅负责体验，权限与最终校验始终在服务端执行。",
);

async function submit(): Promise<void> {
  if (submitting.value) return;
  submitting.value = true;
  setToken(tokenInput.value);
  window.setTimeout(() => {
    submitting.value = false;
  }, 800);
}

function enterDemo(): void {
  useDemoToken();
}

const DEV_ACCOUNTS = [
  { username: "u1", label: "管理员（u1）" },
  { username: "u2", label: "人事（u2）" },
  { username: "u3", label: "员工（u3）" },
  { username: "u4", label: "财务（u4）" },
  { username: "u5", label: "主管（u5）" },
];

async function devLogin(username: string): Promise<void> {
  if (devLogging.value) return;
  devLogging.value = true;
  session.error = "";
  try {
    const result = await api.devLogin(username, "workflow");
    await setToken(result.token);
  } catch (error) {
    session.error = error instanceof Error ? error.message : "登录失败";
  } finally {
    devLogging.value = false;
  }
}
</script>

<template>
  <div class="auth" role="dialog" aria-modal="true" :aria-label="headline">
    <section class="auth__brand">
      <div class="auth__brand-inner">
        <div class="auth__logo">
          <span class="auth__logo-mark">
            <span></span><span></span><span></span><span></span>
          </span>
          <span>Workflow</span>
        </div>
        <h1>把审批，<br />做成一件顺手的事。</h1>
        <p class="auth__lede">
          待办、发起、抄送与流转记录集中在一个工作台。桌面与移动端共用同一套运行时，
          也可以嵌入现有业务系统。
        </p>
        <ul class="auth__features">
          <li><span>01</span> 契约驱动的运行时表单与安全规则</li>
          <li><span>02</span> 待办优先的审批中心与时间线</li>
          <li><span>03</span> Shadow DOM 嵌入式审批组件</li>
        </ul>
        <p class="auth__footnote">Permission checks are never enforced by this client.</p>
      </div>
      <div class="auth__grid" aria-hidden="true"></div>
      <div class="auth__orb auth__orb--a" aria-hidden="true"></div>
      <div class="auth__orb auth__orb--b" aria-hidden="true"></div>
    </section>

    <section class="auth__panel">
      <div class="auth__card">
        <span class="auth__eyebrow">{{ session.authExpired ? "SESSION EXPIRED" : "SIGN IN" }}</span>
        <h2>{{ headline }}</h2>
        <p class="auth__description">{{ description }}</p>

        <form class="auth__form" @submit.prevent="submit">
          <label class="auth__label" for="auth-token">访问令牌</label>
          <textarea
            id="auth-token"
            v-model="tokenInput"
            class="auth__input"
            rows="3"
            autocomplete="off"
            spellcheck="false"
            placeholder="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9…"
          />
          <p class="auth__hint">
            令牌仅保存在当前浏览器的 <code>localStorage["workflow.token"]</code>，不会出现在 URL 中。
          </p>
          <button type="submit" class="btn btn--primary btn--lg auth__submit" :disabled="session.loading || submitting || !tokenInput.trim()">
            <span v-if="session.loading || submitting" class="auth__spinner" aria-hidden="true"></span>
            {{ session.loading ? "正在验证…" : "进入工作台" }}
          </button>
        </form>

        <div v-if="!isMock" class="auth__dev-login">
          <span class="auth__demo-label">开发环境一键登录</span>
          <div class="auth__dev-chips">
            <button
              v-for="account in DEV_ACCOUNTS"
              :key="account.username"
              type="button"
              class="btn btn--sm"
              :disabled="devLogging"
              @click="devLogin(account.username)"
            >
              {{ account.label }}
            </button>
          </div>
          <p class="auth__hint">密码固定为 <code>workflow</code>，仅开发环境可用。</p>
        </div>

        <div v-if="isMock" class="auth__demo">
          <span class="auth__demo-label">本地演示</span>
          <button type="button" class="btn btn--lg" @click="enterDemo">
            <AppIcon name="spark" :size="15" />
            使用演示数据
          </button>
        </div>

        <p v-if="session.error" class="auth__error" role="alert">
          <AppIcon name="warning" :size="14" />
          {{ session.error }}
        </p>

        <p class="auth__dev">
          开发环境生成令牌：<code>node scripts/dev-token.mjs</code>
        </p>
      </div>
    </section>
  </div>
</template>

<style scoped>
.auth {
  position: fixed;
  z-index: 80;
  inset: 0;
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(420px, 0.95fr);
  background: var(--wf-surface);
}

.auth__brand {
  position: relative;
  display: flex;
  overflow: hidden;
  align-items: center;
  padding: 64px clamp(40px, 6vw, 96px);
  background: #101a33;
  color: #f7f9ff;
}

.auth__brand-inner {
  position: relative;
  z-index: 2;
  max-width: 510px;
}

.auth__logo {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 56px;
  font-size: 15px;
  font-weight: 650;
  letter-spacing: -0.01em;
}

.auth__logo-mark {
  display: grid;
  width: 26px;
  height: 26px;
  grid-template-columns: 1fr 1fr;
  gap: 3px;
  padding: 4px;
  border-radius: 7px;
  background: #fff;
}

.auth__logo-mark span {
  border-radius: 1.5px;
  background: #335cff;
}

.auth__logo-mark span:nth-child(2),
.auth__logo-mark span:nth-child(3) {
  opacity: 0.45;
}

.auth h1 {
  font-size: clamp(34px, 4vw, 52px);
  font-weight: 600;
  letter-spacing: -0.045em;
  line-height: 1.18;
}

.auth__lede {
  max-width: 440px;
  margin-top: 22px;
  color: rgba(234, 239, 255, 0.66);
  font-size: 14px;
  line-height: 1.85;
}

.auth__features {
  display: flex;
  flex-direction: column;
  gap: 13px;
  margin-top: 40px;
  padding-top: 28px;
  border-top: 1px solid rgba(255, 255, 255, 0.12);
}

.auth__features li {
  display: flex;
  align-items: center;
  gap: 12px;
  color: rgba(241, 245, 255, 0.9);
  font-size: 13px;
}

.auth__features span {
  color: rgba(255, 255, 255, 0.36);
  font-family: var(--wf-mono);
  font-size: 10px;
}

.auth__footnote {
  margin-top: 52px;
  color: rgba(255, 255, 255, 0.32);
  font-family: var(--wf-mono);
  font-size: 10.5px;
  letter-spacing: 0.02em;
}

.auth__grid {
  position: absolute;
  inset: 0;
  background-image: linear-gradient(rgba(255, 255, 255, 0.045) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255, 255, 255, 0.045) 1px, transparent 1px);
  background-size: 54px 54px;
  mask-image: radial-gradient(circle at 20% 20%, #000 0, transparent 68%);
}

.auth__orb {
  position: absolute;
  border-radius: 50%;
  filter: blur(2px);
}

.auth__orb--a {
  top: -180px;
  right: -160px;
  width: 500px;
  height: 500px;
  background: radial-gradient(circle, rgba(51, 92, 255, 0.5), transparent 68%);
}

.auth__orb--b {
  bottom: -260px;
  left: -80px;
  width: 560px;
  height: 560px;
  background: radial-gradient(circle, rgba(65, 196, 168, 0.16), transparent 66%);
}

.auth__panel {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 40px clamp(24px, 5vw, 72px);
  background: var(--wf-bg-elevated);
}

.auth__card {
  width: min(430px, 100%);
}

.auth__eyebrow {
  color: var(--wf-accent);
  font-family: var(--wf-mono);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.14em;
}

.auth__card h2 {
  margin-top: 12px;
  color: var(--wf-text);
  font-size: 28px;
  font-weight: 650;
  letter-spacing: -0.035em;
}

.auth__description {
  margin-top: 10px;
  color: var(--wf-text-2);
  font-size: 13px;
  line-height: 1.75;
}

.auth__form {
  margin-top: 28px;
}

.auth__label {
  display: block;
  margin-bottom: 7px;
  color: var(--wf-text);
  font-size: 12px;
  font-weight: 600;
}

.auth__input {
  width: 100%;
  padding: 11px 12px;
  border: 1px solid var(--wf-border-strong);
  border-radius: 9px;
  outline: none;
  background: #fff;
  color: var(--wf-text);
  font-family: var(--wf-mono);
  font-size: 11.5px;
  line-height: 1.7;
  resize: vertical;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.auth__input:focus {
  border-color: var(--wf-accent);
  box-shadow: 0 0 0 3px var(--wf-accent-ring);
}

.auth__hint {
  margin-top: 7px;
  color: var(--wf-text-3);
  font-size: 11px;
  line-height: 1.65;
}

.auth__hint code,
.auth__dev code {
  padding: 1px 4px;
  border-radius: 3px;
  background: var(--wf-surface-3);
  color: var(--wf-text-2);
  font-family: var(--wf-mono);
  font-size: 10.5px;
}

.auth__submit {
  width: 100%;
  margin-top: 20px;
}

.auth__demo {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 12px;
}

.auth__dev-login {
  margin-top: 16px;
}

.auth__dev-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}

.auth__dev-chips .btn {
  flex: none;
}

.auth__demo .btn {
  flex: 1;
}

.auth__demo-label {
  flex: none;
  color: var(--wf-text-3);
  font-size: 10px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.auth__error {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 14px;
  padding: 9px 10px;
  border-radius: 7px;
  background: var(--wf-danger-soft);
  color: var(--wf-danger-strong);
  font-size: 12px;
}

.auth__dev {
  margin-top: 28px;
  padding-top: 18px;
  border-top: 1px solid var(--wf-border);
  color: var(--wf-text-3);
  font-size: 11px;
}

.auth__spinner {
  width: 13px;
  height: 13px;
  border: 1.5px solid rgba(255, 255, 255, 0.45);
  border-top-color: #fff;
  border-radius: 50%;
  animation: auth-spin 0.7s linear infinite;
}

@keyframes auth-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 900px) {
  .auth {
    grid-template-columns: 1fr;
    overflow-y: auto;
  }

  .auth__brand {
    display: none;
  }

  .auth__panel {
    min-height: 100dvh;
    padding: 32px 22px;
  }

  .auth__card {
    max-width: 400px;
  }
}
</style>
