import { reactive } from "vue";
import {
  api,
  ApiError,
  clearLookupCache,
  onAuthExpired,
  readToken,
  USE_MOCK,
  writeToken,
  type Identity,
} from "@workflow/client";

const MOCK_TOKEN = "mock-demo-token";

interface SessionState {
  identity: Identity | null;
  token: string;
  ready: boolean;
  loading: boolean;
  authExpired: boolean;
  error: string;
}

export const session = reactive<SessionState>({
  identity: null,
  token: readToken(),
  ready: false,
  loading: false,
  authExpired: false,
  error: "",
});

export const isMock = USE_MOCK;

onAuthExpired(() => {
  clearLookupCache();
  session.authExpired = true;
  session.ready = true;
});

export async function bootstrap(): Promise<void> {
  session.error = "";
  if (USE_MOCK && !session.token && !session.authExpired) {
    session.token = MOCK_TOKEN;
    writeToken(MOCK_TOKEN);
  }
  if (!session.token) {
    session.ready = true;
    session.identity = null;
    return;
  }

  session.loading = true;
  try {
    session.identity = await api.getMe();
    session.authExpired = false;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      session.authExpired = true;
    } else {
      session.error = error instanceof Error ? error.message : "无法加载登录信息。";
    }
  } finally {
    session.loading = false;
    session.ready = true;
  }
}

export async function setToken(token: string): Promise<void> {
  const trimmed = token.trim();
  if (!trimmed) {
    session.error = "请输入访问令牌。";
    return;
  }
  clearLookupCache();
  session.token = trimmed;
  session.identity = null;
  session.authExpired = false;
  session.ready = false;
  writeToken(trimmed);
  await bootstrap();
}

export function useDemoToken(): void {
  setToken(MOCK_TOKEN);
}

export function logout(): void {
  clearLookupCache();
  writeToken("");
  session.token = "";
  session.identity = null;
  session.authExpired = false;
  session.error = "";
  session.ready = true;
}

export function clearAuthExpired(): void {
  session.authExpired = false;
}
