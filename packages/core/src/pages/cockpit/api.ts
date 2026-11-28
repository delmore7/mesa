/**
 * 驾驶舱 ↔ sidecar 的 HTTP 客户端（N 卡 R2-B B1/B3）。
 *
 * 三条约定：
 *   - **只走同源相对路径 `/api/*`**：前端不记 sidecar 的端口。dev 期由 Vite 代理、
 *     产物期由 `modu cockpit` 同一个进程 serve，两种形态都不需要改配置。
 *   - **错误一律转成 `CockpitFailure`**：页面要能区分「sidecar 没起」（连不上）
 *     与「请求被拒」（4xx/5xx + problems）。混成一个「加载失败」会让人去查数据，
 *     而实际原因是没启动服务。
 *   - **不在浏览器里算 hash**：`beforeHash` 一律用快照里给的 `hash` 字段。
 *     两套实现一定会分叉，而分叉的症状是「什么都没改，却报不匹配」。
 */
import type { ChangeSet } from "../../proposal/changeSet.ts";
import type {
  CockpitPageDetail,
  CockpitProposalConflict,
  CockpitProposalSummary,
  CockpitSnapshot,
} from "../../cockpit/types.ts";

export interface CockpitFailure {
  ok: false;
  /** `offline` = 连不上 sidecar（不是服务端拒绝） */
  kind: "offline" | "rejected";
  status?: number;
  problems: string[];
}

async function request<T>(input: string, init?: RequestInit): Promise<T | CockpitFailure> {
  let response: Response;
  try {
    response = await fetch(input, {
      ...init,
      headers: {
        ...(init?.body ? { "content-type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    });
  } catch (error) {
    return {
      ok: false,
      kind: "offline",
      problems: [
        "连不上驾驶舱 sidecar",
        "    先在一个终端里跑：modu cockpit --project <项目目录>（或 npm run dev:cockpit 会一并起代理）",
        error instanceof Error ? error.message : String(error),
      ],
    };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return {
      ok: false,
      kind: "rejected",
      status: response.status,
      problems: [`sidecar 返回了非 JSON（HTTP ${response.status}）`],
    };
  }
  if (!response.ok) {
    const problems = Array.isArray((body as { problems?: unknown }).problems)
      ? ((body as { problems: unknown[] }).problems.map((item) => String(item)))
      : [String((body as { error?: unknown }).error ?? `HTTP ${response.status}`)];
    return { ok: false, kind: "rejected", status: response.status, problems };
  }
  return body as T;
}

export function isFailure(value: unknown): value is CockpitFailure {
  return Boolean(value) && typeof value === "object" && (value as { ok?: unknown }).ok === false;
}

export async function loadSnapshot(): Promise<{ ok: true; snapshot: CockpitSnapshot } | CockpitFailure> {
  const result = await request<{ ok: true; snapshot: CockpitSnapshot }>("/api/cockpit/project");
  if (isFailure(result)) return result;
  if (!result.snapshot) {
    return { ok: false, kind: "rejected", problems: ["sidecar 返回里没有 snapshot"] };
  }
  return result;
}

export async function loadPageDetail(
  id: string,
): Promise<{ ok: true; detail: CockpitPageDetail } | CockpitFailure> {
  const result = await request<{ ok: true; detail: CockpitPageDetail }>(
    `/api/cockpit/page/${encodeURIComponent(id)}`,
  );
  return isFailure(result) ? result : result;
}

export async function loadProposals(): Promise<
  { ok: true; entries: CockpitProposalSummary[]; problems: string[] } | CockpitFailure
> {
  const result = await request<{ ok: true; entries: CockpitProposalSummary[]; problems: string[] }>("/api/changes");
  return isFailure(result) ? result : result;
}

/**
 * 详情。`conflicts` 是 sidecar 算好的「同一目标上的其它未应用提案」：
 * 判据（含覆盖式目标的识别）只允许有一份，所以前端不拿 `items[].target` 自己比对。
 */
export async function loadProposal(
  id: string,
): Promise<{ ok: true; changeSet: ChangeSet; problems: string[]; conflicts: CockpitProposalConflict[] } | CockpitFailure> {
  const result = await request<{ ok: true; changeSet: ChangeSet; problems: string[]; conflicts?: CockpitProposalConflict[] }>(
    `/api/changes/${encodeURIComponent(id)}`,
  );
  if (isFailure(result)) return result;
  return { ok: true, changeSet: result.changeSet, problems: result.problems, conflicts: result.conflicts ?? [] };
}

/**
 * 提交提案。
 *
 * 201 也回 `conflicts`（不为空不代表失败）：两份提案打同一个文件是正常协作，
 * 但「都批了也只能活一份」这件事必须在提交后就看见，而不是等 CLI 应用时撞 beforeHash。
 */
export async function submitChange(
  changeSet: ChangeSet,
): Promise<{ ok: true; changeSet: ChangeSet; path: string; conflicts: CockpitProposalConflict[] } | CockpitFailure> {
  const result = await request<{ ok: true; changeSet: ChangeSet; path: string; conflicts?: CockpitProposalConflict[] }>("/api/changes", {
    method: "POST",
    body: JSON.stringify(changeSet),
  });
  if (isFailure(result)) return result;
  return { ok: true, changeSet: result.changeSet, path: result.path, conflicts: result.conflicts ?? [] };
}

export async function decideChange(
  id: string,
  action: "approve" | "reject",
  note?: string,
): Promise<{ ok: true; changeSet: ChangeSet; from: string; to: string } | CockpitFailure> {
  const result = await request<{ ok: true; changeSet: ChangeSet; from: string; to: string }>(
    `/api/changes/${encodeURIComponent(id)}/decision`,
    { method: "POST", body: JSON.stringify({ action, ...(note ? { note } : {}) }) },
  );
  return isFailure(result) ? result : result;
}

export interface AttentionItem {
  id: string;
  title: string;
  bucket: string;
  why: string;
}

export interface AttentionPayload {
  ok: true;
  buckets: { id: string; label: string; items: AttentionItem[] }[];
  totals: Record<string, number>;
  problems: string[];
}

/** 注意力视图（派生，不落盘）：按「为什么需要你」分桶 */
export async function loadAttention(): Promise<AttentionPayload | CockpitFailure> {
  return request<AttentionPayload>("/api/attention");
}
