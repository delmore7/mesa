/**
 * 项目注册表：studio 管理的项目清单（本机维度，不按 appId 命名空间）。
 *
 * 为什么是平台级键而不是 `oct-modu:<appId>:*`：
 * 项目清单**先于**项目存在（要先知道有哪些项目，才知道当前 appId 是哪个），
 * 与 `oct-modu:app`（当前应用）同属平台级状态，故沿用同一先例。
 *
 * 存什么：
 *  - 项目元数据（id/title/rootName/时间）—— 轻量、可 JSON
 *  - 目录句柄（FSA handle）—— 结构化可存 IndexedDB，按项目分开存，
 *    避免一个坏句柄毁掉整份清单
 */
import { dbDelete, dbGet, dbSet } from "../config/localDb.ts";
import type { ProjectRecord } from "./types.ts";

const PROJECTS_KEY = "oct-modu:workspace-projects:v1";
const CURRENT_KEY = "oct-modu:workspace-current:v1";
const handleKey = (id: string): string => `oct-modu:workspace-handle:${id}:v1`;

/** 全部项目（按最近打开倒序） */
export async function listProjects(): Promise<ProjectRecord[]> {
  const raw = (await dbGet(PROJECTS_KEY)) as unknown;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is ProjectRecord => Boolean(item) && typeof (item as ProjectRecord).id === "string")
    .sort((a, b) => (b.openedAt ?? 0) - (a.openedAt ?? 0));
}

/** 新增或更新一个项目（按 id 覆盖，保留 createdAt） */
export async function upsertProject(input: {
  id: string;
  title: string;
  rootName: string;
}): Promise<ProjectRecord> {
  const all = await listProjects();
  const existing = all.find((item) => item.id === input.id);
  const record: ProjectRecord = {
    id: input.id,
    title: input.title,
    rootName: input.rootName,
    createdAt: existing?.createdAt ?? Date.now(),
    openedAt: Date.now(),
  };
  await dbSet(PROJECTS_KEY, [record, ...all.filter((item) => item.id !== input.id)]);
  return record;
}

/** 从清单移除（只忘记，不删任何文件） */
export async function removeProject(id: string): Promise<void> {
  const all = await listProjects();
  await dbSet(PROJECTS_KEY, all.filter((item) => item.id !== id));
  await dbDelete(handleKey(id));
  if ((await getCurrentProjectId()) === id) await setCurrentProjectId(undefined);
}

export async function getCurrentProjectId(): Promise<string | undefined> {
  const raw = (await dbGet(CURRENT_KEY)) as { projectId?: string } | undefined;
  return raw?.projectId;
}

export async function setCurrentProjectId(projectId: string | undefined): Promise<void> {
  if (!projectId) {
    await dbDelete(CURRENT_KEY);
    return;
  }
  await dbSet(CURRENT_KEY, { projectId, at: Date.now() });
  // 顺带刷新 openedAt
  const all = await listProjects();
  const target = all.find((item) => item.id === projectId);
  if (target) await dbSet(PROJECTS_KEY, [{ ...target, openedAt: Date.now() }, ...all.filter((i) => i.id !== projectId)]);
}

export async function saveHandle(projectId: string, handle: unknown): Promise<void> {
  await dbSet(handleKey(projectId), handle);
}

export async function getHandle<T = unknown>(projectId: string): Promise<T | undefined> {
  return (await dbGet(handleKey(projectId))) as T | undefined;
}

export async function clearHandle(projectId: string): Promise<void> {
  await dbDelete(handleKey(projectId));
}
