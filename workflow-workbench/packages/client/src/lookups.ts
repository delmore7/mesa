/**
 * Session-scoped lookup caches used by the workbench form runtime.
 *
 * The caches intentionally swallow lookup failures: forms must keep rendering
 * with their raw values when a dictionary or directory is unavailable.
 */
import type {
  FormLookups,
  LookupAttachment,
  LookupOrgUnit,
} from "@workflow/form-runtime";
import { api } from "./client.ts";
import type { AttachmentMeta, DirectoryUser, OrgUnitNode } from "./types.ts";

const USER_BATCH_SIZE = 50;

const dictionaryCache = new Map<string, Map<unknown, string>>();
const dictionaryPending = new Map<string, Promise<Map<unknown, string>>>();

const userCache = new Map<string, string>();
const userPending = new Map<string, Promise<void>>();

const searchCache = new Map<string, DirectoryUser[]>();
const searchPending = new Map<string, Promise<DirectoryUser[]>>();
let orgUnitOptions: LookupOrgUnit[] | null = null;
let orgUnitPending: Promise<LookupOrgUnit[]> | null = null;
const attachmentCache = new Map<string, LookupAttachment>();

/** Called when the bearer token changes so cached data never crosses sessions. */
export function clearLookupCache(): void {
  dictionaryCache.clear();
  dictionaryPending.clear();
  userCache.clear();
  userPending.clear();
  searchCache.clear();
  searchPending.clear();
  orgUnitOptions = null;
  orgUnitPending = null;
  attachmentCache.clear();
}

export async function getDictionaryItems(code: string): Promise<Map<unknown, string>> {
  const key = code.trim();
  if (!key) return new Map();
  const cached = dictionaryCache.get(key);
  if (cached) return cached;

  let request = dictionaryPending.get(key);
  if (!request) {
    request = api
      .listDictionaryItems(key)
      .then((page) => {
        const items = new Map<unknown, string>();
        for (const item of page.items) {
          if (item.enabled === false) continue;
          items.set(item.value, item.label);
        }
        dictionaryCache.set(key, items);
        return items;
      })
      .catch(() => new Map<unknown, string>())
      .finally(() => {
        if (dictionaryPending.get(key) === request) dictionaryPending.delete(key);
      });
    dictionaryPending.set(key, request);
  }
  return request;
}

async function requestUsers(ids: string[]): Promise<void> {
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += USER_BATCH_SIZE) {
    chunks.push(ids.slice(index, index + USER_BATCH_SIZE));
  }
  const pages = await Promise.allSettled(
    chunks.map((chunk) => api.getUsersByIds(chunk)),
  );
  for (const page of pages) {
    if (page.status !== "fulfilled") continue;
    for (const user of page.value.items) {
      if (user?.id && user.name) userCache.set(user.id, user.name);
    }
  }
}

/** Resolve names for the given ids. Missing ids are omitted, never fabricated. */
export async function getUsers(ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();

  const waits: Array<Promise<void>> = [];
  const batch: string[] = [];
  for (const id of unique) {
    if (userCache.has(id)) continue;
    const pending = userPending.get(id);
    if (pending) {
      waits.push(pending);
    } else {
      batch.push(id);
    }
  }

  if (batch.length) {
    let tracked: Promise<void>;
    tracked = requestUsers(batch)
      .catch(() => undefined)
      .finally(() => {
        for (const id of batch) {
          if (userPending.get(id) === tracked) userPending.delete(id);
        }
      });
    for (const id of batch) userPending.set(id, tracked);
    waits.push(tracked);
  }

  await Promise.all(waits);
  const resolved = new Map<string, string>();
  for (const id of unique) {
    const name = userCache.get(id);
    if (name) resolved.set(id, name);
  }
  return resolved;
}

export async function searchUsers(
  query: string,
  limit = 20,
  orgUnitId?: string,
): Promise<DirectoryUser[]> {
  const normalized = query.trim();
  const key = `${normalized.toLowerCase()}|${limit}|${orgUnitId ?? "all"}`;
  const cached = searchCache.get(key);
  if (cached) return cached;

  let request = searchPending.get(key);
  if (!request) {
    request = (orgUnitId
      ? api.listUsersByOrgUnit(orgUnitId).then((page) => {
          const needle = normalized.toLowerCase();
          return page.items.filter((user) => {
            if (!user?.id || !user.name) return false;
            if (!needle) return true;
            return `${user.name} ${user.email ?? ""} ${user.username ?? ""}`
              .toLowerCase()
              .includes(needle);
          });
        })
      : api.searchUsers(normalized || undefined, limit).then((page) => page.items)
    )
      .then((items) => {
        const matched = items.filter((user) => user?.id && user.name).slice(0, limit);
        searchCache.set(key, matched);
        return matched;
      })
      .catch(() => [] as DirectoryUser[])
      .finally(() => {
        if (searchPending.get(key) === request) searchPending.delete(key);
      });
    searchPending.set(key, request);
  }
  return request;
}

/** Adapter passed to `@workflow/form-runtime`; the runtime stays host-agnostic. */
export async function listOrgUnitOptions(): Promise<LookupOrgUnit[]> {
  if (orgUnitOptions) return orgUnitOptions;
  if (!orgUnitPending) {
    orgUnitPending = api
      .getOrgUnitTree()
      .then((page) => {
        const rows: LookupOrgUnit[] = [];
        const walk = (nodes: OrgUnitNode[], depth: number): void => {
          for (const node of nodes) {
            rows.push({ id: node.id, name: node.name, depth });
            walk(node.children ?? [], depth + 1);
          }
        };
        walk(page.items, 0);
        orgUnitOptions = rows;
        return rows;
      })
      .catch(() => [] as LookupOrgUnit[])
      .finally(() => {
        orgUnitPending = null;
      });
  }
  return orgUnitPending;
}

export async function downloadAttachment(id: string, fallbackName?: string): Promise<void> {
  const blob = await api.downloadAttachment(id);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = attachmentCache.get(id)?.name ?? fallbackName ?? id;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function toAttachment(meta: AttachmentMeta): LookupAttachment {
  return {
    id: meta.id,
    name: meta.name,
    mimeType: meta.mimeType,
    size: meta.size,
  };
}

async function getAttachments(ids: string[]): Promise<LookupAttachment[]> {
  const missing = [...new Set(ids)].filter((id) => !attachmentCache.has(id));
  await Promise.allSettled(
    missing.map(async (id) => {
      try {
        const meta = await api.getAttachmentMeta(id);
        attachmentCache.set(id, toAttachment(meta));
      } catch {
        // Keep raw ids when metadata is unavailable.
      }
    }),
  );
  return ids.map((id) => attachmentCache.get(id)).filter(Boolean) as LookupAttachment[];
}

export function createFormLookups(instanceId?: string): FormLookups {
  return {
    dictionary: async (code) =>
      [...(await getDictionaryItems(code))].map(([value, label]) => ({ value, label })),
    users: async (ids) =>
      [...(await getUsers(ids))].map(([id, name]) => ({ id, name })),
    searchUsers: async (query, orgUnitId) =>
      (await searchUsers(query, 20, orgUnitId)).map((user) => ({
        id: user.id,
        name: user.name,
      })),
    orgUnits: listOrgUnitOptions,
    ...(instanceId
      ? {
          uploadAttachment: async (file: File, fieldId?: string) => {
            const uploaded = await api.uploadAttachment(
              file,
              instanceId,
              fieldId ?? "attachment",
            );
            const result = toAttachment(uploaded);
            attachmentCache.set(result.id, result);
            return result;
          },
          attachments: getAttachments,
          downloadAttachment,
        }
      : {}),
  };
}

export const formLookups: FormLookups = createFormLookups();
