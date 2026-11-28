/**
 * 项目级工作租约（交付闭环 P3：并发准入）——`.modu/.work-lease.json`。
 *
 * 为什么需要：两个 agent 同时改一个项目时，`beforeHash` 只会在 apply 时兜底（409），
 * 而那时两边都已经把活干完了。准入要更早：**开工前占位**，满了就排队。
 *
 * 形态刻意最小：一个文件、N 个槽位、带 pid 与心跳。**不是分布式锁**——跨主机部署时
 * 各自看各自的租约（与 dataLock 同一诚实边界），要跨机协调得等真正的队列。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const LEASE_FILE = ".modu/.work-lease.json";
export const DEFAULT_SLOTS = 2;
const STALE_MS = 5 * 60 * 1000;

interface LeaseEntry {
  id: string;
  pid: number;
  kind: string;
  at: string;
  heartbeatAt: string;
}

interface LeaseFile {
  version: 1;
  slots: LeaseEntry[];
}

function leasePath(projectDir: string): string {
  return path.join(projectDir, LEASE_FILE);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function load(projectDir: string): LeaseFile {
  const file = leasePath(projectDir);
  if (!existsSync(file)) return { version: 1, slots: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as LeaseFile;
    return { version: 1, slots: Array.isArray(parsed.slots) ? parsed.slots : [] };
  } catch {
    return { version: 1, slots: [] };
  }
}

function save(projectDir: string, lease: LeaseFile): void {
  const file = leasePath(projectDir);
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${Date.now()}`;
  writeFileSync(temp, `${JSON.stringify(lease, null, 2)}\n`, "utf8");
  renameSync(temp, file);
}

function isStale(entry: LeaseEntry, now: number): boolean {
  if (!alive(entry.pid)) return true;
  return now - Date.parse(entry.heartbeatAt) > STALE_MS;
}

export interface AcquireResult {
  ok: boolean;
  /** 拿不到时排在第几位（1 = 下一个） */
  position?: number;
  /** 占位 id（释放时用） */
  id?: string;
  /** 本次清理掉的陈旧占位（可观测） */
  reaped?: number;
}

export function acquireWorkLease(
  projectDir: string,
  input: { kind: string; pid?: number; now?: () => Date; slots?: number },
): AcquireResult {
  const nowFn = input.now ?? (() => new Date());
  const now = nowFn();
  const lease = load(projectDir);
  const slots = input.slots ?? DEFAULT_SLOTS;
  const live = lease.slots.filter((entry) => !isStale(entry, now.getTime()));
  const reaped = lease.slots.length - live.length;

  if (live.length >= slots) {
    return { ok: false, position: live.length - slots + 1, reaped };
  }
  const id = `lease-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const entry: LeaseEntry = {
    id,
    pid: input.pid ?? process.pid,
    kind: input.kind,
    at: now.toISOString(),
    heartbeatAt: now.toISOString(),
  };
  save(projectDir, { version: 1, slots: [...live, entry] });
  return { ok: true, id, reaped };
}

export function heartbeatWorkLease(projectDir: string, id: string, now = new Date()): boolean {
  const lease = load(projectDir);
  const entry = lease.slots.find((item) => item.id === id);
  if (!entry) return false;
  entry.heartbeatAt = now.toISOString();
  save(projectDir, lease);
  return true;
}

export function releaseWorkLease(projectDir: string, id: string): void {
  const lease = load(projectDir);
  const next = lease.slots.filter((entry) => entry.id !== id);
  if (next.length !== lease.slots.length) save(projectDir, { version: 1, slots: next });
}

/** 只读快照（注意力视图 / 排障用） */
export function readWorkLease(projectDir: string): { live: number; slots: number; entries: { id: string; kind: string; pid: number; at: string }[] } {
  const lease = load(projectDir);
  const now = Date.now();
  const live = lease.slots.filter((entry) => !isStale(entry, now));
  return {
    live: live.length,
    slots: Math.max(live.length, DEFAULT_SLOTS),
    entries: live.map((entry) => ({ id: entry.id, kind: entry.kind, pid: entry.pid, at: entry.at })),
  };
}
