/**
 * 外部 kind 装载（contribution-face.md S2）：已启用清单的 `contributes[face=datasource]`
 * → 本应用的「外部 kind 表」（kind → 端点/能力）。
 *
 * 纪律：
 *  - **每应用一张表**：kind 的端点属于应用配置，不进进程级全局表（多应用隔离，L160 同口径）；
 *  - **fail-closed**：清单结构问题 / 跨清单重复 kind 直接抛（同插件装载口径：坏清单不起服务）；
 *  - **与插件面解耦**：contributes 是进程外登记（端点），不参与脚本装载与签名校验；
 *  - 端点协议：数据代理 HTTP 上游（PostgREST 只读子集：select/order/limit/offset + eq 过滤；
 *    总数经 `Prefer: count=` / `Content-Range`）——与 `rest` / `postgrest` 通道同一份转发器，
 *    能力表保守取 false（无游标/聚合/关系展开/估算计数），见 dataProxy.caps()。
 */
import { listProjectExtensionManifests, MANIFEST_CONTRIBUTION_FACES } from "./pluginFiles.ts";

export interface ExternalKind {
  /** 外部 kind 名（如 modbus） */
  kind: string;
  title?: string;
  /** 清单声明的进程外端点（http(s)，无凭据） */
  endpoint: string;
  capabilities: string[];
  /** 来源清单 id（诊断用） */
  manifestId: string;
}

export interface ExternalFlowEngine {
  kind: string;
  title?: string;
  endpoint: string;
  capabilities: string[];
  manifestId: string;
}

export interface LoadedExternalKinds {
  kinds: Map<string, ExternalKind>;
  /** 流程引擎面（contribution-face §6）：每应用至多一个启用声明；未声明 = 零存在 */
  flowEngine?: ExternalFlowEngine;
  problems: string[];
}

/** 从项目清单装载外部 kind 表（只读；不执行任何代码） */
export function loadExternalKinds(projectDir: string | undefined): LoadedExternalKinds {
  const kinds = new Map<string, ExternalKind>();
  let flowEngine: ExternalFlowEngine | undefined;
  if (!projectDir) return { kinds, problems: [] };
  const listed = listProjectExtensionManifests(projectDir);
  const problems = [...listed.problems];
  for (const manifest of listed.manifests) {
    if (!manifest.enabled) continue;
    for (const item of manifest.contributes ?? []) {
      if (!MANIFEST_CONTRIBUTION_FACES.includes(item.face)) continue;
      if (item.face === "flow-engine") {
        if (flowEngine) {
          problems.push(`flow-engine 面每应用至多一个启用声明（已由 ${flowEngine.manifestId} 登记 ${flowEngine.kind}，${manifest.id} 又登记 ${item.kind}）`);
          continue;
        }
        flowEngine = { kind: item.kind, ...(item.title ? { title: item.title } : {}), endpoint: item.endpoint, capabilities: item.capabilities, manifestId: manifest.id };
        continue;
      }
      if (kinds.has(item.kind)) {
        problems.push(`kind "${item.kind}" 同时被清单 ${kinds.get(item.kind)!.manifestId} 与 ${manifest.id} 登记——一个 kind 只允许一个启用清单`);
        continue;
      }
      kinds.set(item.kind, {
        kind: item.kind,
        ...(item.title ? { title: item.title } : {}),
        endpoint: item.endpoint,
        capabilities: item.capabilities,
        manifestId: manifest.id,
      });
    }
  }
  return { kinds, ...(flowEngine ? { flowEngine } : {}), problems };
}

/** 外部 kind 的端点（数据源条目没写 baseUrl 时兜底） */
export function externalKindEndpoint(kinds: ReadonlyMap<string, ExternalKind>, kind: string): string | undefined {
  return kinds.get(kind)?.endpoint;
}

/** 数据源条目的 kind 是否为外部 kind（dataProxy 判定用） */
export function isExternalKind(kinds: ReadonlyMap<string, ExternalKind> | undefined, kind: string): boolean {
  return Boolean(kinds?.has(kind));
}
