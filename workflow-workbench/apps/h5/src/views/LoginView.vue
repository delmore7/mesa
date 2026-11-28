<script setup lang="ts">
import { ref } from "vue";
import { api } from "@workflow/client";
import MButton from "../components/MButton.vue";
import MIcon from "../components/MIcon.vue";
import { isMock, session, setToken, useDemoToken } from "../stores/session.ts";

const tokenInput = ref("");
const submitting = ref(false);
const devLogging = ref(false);

async function submit(): Promise<void> {
  if (submitting.value || !tokenInput.value.trim()) return;
  submitting.value = true;
  try {
    await setToken(tokenInput.value);
  } finally {
    submitting.value = false;
  }
}

const DEV_ACCOUNTS = [
  { username: "u1", label: "管理员" },
  { username: "u2", label: "人事" },
  { username: "u3", label: "员工" },
  { username: "u4", label: "财务" },
  { username: "u5", label: "主管" },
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
  <div class="login">
    <div class="login__glow login__glow--a" aria-hidden="true"></div>
    <div class="login__glow login__glow--b" aria-hidden="true"></div>

    <header class="login__brand">
      <span class="login__mark" aria-hidden="true">
        <span></span><span></span><span></span><span></span>
      </span>
      <span class="login__brand-name">Workflow</span>
      <span class="login__brand-tag">MOBILE</span>
    </header>

    <section class="login__intro">
      <p class="login__eyebrow">APPROVAL ON THE GO</p>
      <h1>审批，<br />随时处理。</h1>
      <p class="login__lede">待办、发起、抄送与流转记录，装进口袋里。</p>
    </section>

    <section class="login__panel">
      <div class="login__card">
        <h2>{{ session.authExpired ? "登录已过期" : "进入移动审批" }}</h2>
        <p class="login__description">
          {{
            session.authExpired
              ? "当前令牌已失效，粘贴新的访问令牌后继续处理待办。"
              : "使用 workflow-server 签发的 Bearer Token 登录，权限与校验始终在服务端执行。"
          }}
        </p>

        <form class="login__form" @submit.prevent="submit">
          <label class="login__label" for="h5-token">访问令牌</label>
          <textarea
            id="h5-token"
            v-model="tokenInput"
            class="login__input"
            rows="3"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            placeholder="粘贴 Bearer Token"
          />
          <MButton
            type="submit"
            variant="primary"
            size="lg"
            block
            :loading="submitting || session.loading"
            :disabled="!tokenInput.trim()"
          >
            {{ session.loading ? "正在验证…" : "进入工作台" }}
          </MButton>
        </form>

        <div v-if="!isMock" class="login__demo login__dev">
          <span>开发环境一键登录</span>
          <div class="login__dev-chips">
            <MButton
              v-for="account in DEV_ACCOUNTS"
              :key="account.username"
              variant="soft"
              size="sm"
              :disabled="devLogging"
              @click="devLogin(account.username)"
            >
              {{ account.label }}
            </MButton>
          </div>
        </div>

        <div v-if="isMock" class="login__demo">
          <span>本地演示</span>
          <MButton variant="soft" size="sm" @click="useDemoToken">
            <MIcon name="spark" :size="14" />
            使用演示数据
          </MButton>
        </div>

        <p v-if="session.error" class="m-error" role="alert">{{ session.error }}</p>

        <p class="login__hint">
          <MIcon name="lock" :size="12" />
          令牌仅保存在当前浏览器，不会写入 URL 或日志。
        </p>
      </div>
    </section>
  </div>
</template>

<style scoped>
.login {
  position: relative;
  display: flex;
  overflow: hidden;
  min-height: 100dvh;
  flex-direction: column;
  padding: calc(28px + var(--m-safe-top)) 22px calc(24px + var(--m-safe-bottom));
  background:
    radial-gradient(circle at 82% 8%, rgba(51, 92, 255, 0.4), transparent 42%),
    radial-gradient(circle at 8% 92%, rgba(39, 170, 150, 0.22), transparent 40%),
    var(--m-navy);
  color: #fff;
}

.login__glow {
  position: absolute;
  border-radius: 50%;
  filter: blur(10px);
  pointer-events: none;
}

.login__glow--a {
  top: -120px;
  right: -80px;
  width: 280px;
  height: 280px;
  background: radial-gradient(circle, rgba(51, 92, 255, 0.5), transparent 68%);
}

.login__glow--b {
  bottom: 40px;
  left: -120px;
  width: 260px;
  height: 260px;
  background: radial-gradient(circle, rgba(62, 191, 160, 0.18), transparent 66%);
}

.login__brand {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 9px;
}

.login__mark {
  display: grid;
  width: 28px;
  height: 28px;
  grid-template-columns: 1fr 1fr;
  gap: 3px;
  padding: 4px;
  border-radius: 8px;
  background: #fff;
}

.login__mark span {
  border-radius: 1.5px;
  background: var(--m-accent);
}

.login__mark span:nth-child(2),
.login__mark span:nth-child(3) {
  opacity: 0.42;
}

.login__brand-name {
  font-size: 15px;
  font-weight: 650;
  letter-spacing: -0.01em;
}

.login__brand-tag {
  margin-left: auto;
  padding: 2px 7px;
  border: 1px solid rgba(255, 255, 255, 0.22);
  border-radius: var(--m-radius-pill);
  color: rgba(255, 255, 255, 0.55);
  font-family: var(--m-mono);
  font-size: 9px;
  letter-spacing: 0.12em;
}

.login__intro {
  position: relative;
  z-index: 1;
  padding: 46px 4px 28px;
}

.login__eyebrow {
  color: rgba(185, 200, 255, 0.7);
  font-family: var(--m-mono);
  font-size: 9.5px;
  letter-spacing: 0.16em;
}

.login__intro h1 {
  margin-top: 10px;
  font-size: 34px;
  font-weight: 650;
  letter-spacing: -0.045em;
  line-height: 1.18;
}

.login__lede {
  margin-top: 12px;
  color: rgba(234, 239, 255, 0.62);
  font-size: 13.5px;
  line-height: 1.7;
}

.login__panel {
  position: relative;
  z-index: 1;
  display: flex;
  flex: 1;
  align-items: flex-end;
}

.login__card {
  width: 100%;
  padding: 20px 18px 16px;
  border-radius: 20px;
  background: rgba(255, 255, 255, 0.98);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.32);
  color: var(--m-text);
}

.login__card h2 {
  font-size: 19px;
  font-weight: 650;
  letter-spacing: -0.025em;
}

.login__description {
  margin-top: 6px;
  color: var(--m-text-3);
  font-size: 12.5px;
  line-height: 1.6;
}

.login__form {
  display: flex;
  flex-direction: column;
  gap: 9px;
  margin-top: 16px;
}

.login__label {
  color: var(--m-text-2);
  font-size: 12.5px;
  font-weight: 600;
}

.login__input {
  width: 100%;
  padding: 11px 12px;
  border: 1px solid var(--m-border-strong);
  border-radius: var(--m-radius);
  outline: none;
  background: var(--m-surface-2);
  color: var(--m-text);
  font-family: var(--m-mono);
  font-size: 13px;
  line-height: 1.6;
  resize: none;
}

.login__input:focus {
  border-color: var(--m-accent);
  box-shadow: 0 0 0 3px var(--m-accent-ring);
}

.login__form .m-btn {
  margin-top: 3px;
}

.login__demo {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--m-border);
  color: var(--m-text-3);
  font-size: 11px;
  letter-spacing: 0.06em;
}

.login__dev {
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
}

.login__dev-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.login__hint {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 14px;
  color: var(--m-text-4);
  font-size: 10.5px;
  line-height: 1.5;
}
</style>
