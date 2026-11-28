/**
 * `.modu/models.json` 的文件形态解析（纯函数、零 import —— Node 与浏览器共用一份）。
 *
 * 两种形态都收（与 commands/rules 的 readKind 同一口径）：
 *   - 裸数组 `[ModelSpec, ...]`
 *   - 信封 `{ "version": 1, "models": [ ... ] }`
 *
 * 为什么必须有这一份：解析口径曾散在服务端四处，且**三处口径互相矛盾**——
 * serve 装载（logicService.loadProjectModels）与数据代理（dataProxy.loadModelSpecs）
 * 收两种形态，`modu model`（modelCli.readModels）只收数组，种子排序（seedImport.loadModels）
 * 遇到信封形态静默当「没有模型」。同一个文件在 serve 下建得出表、在 CLI 下报
 * 「必须是数组」，这就是「两边各写一份就会分叉」的实证（seedFile.ts 白名单条款同款）。
 *
 * 校验（列类型/关系/标识符白名单）不在这里——那是 projectValidate.validateModelsFile
 * 的职责；本文件只回答「这份 JSON 是不是合法的模型文件形态」。
 */
import type { ModelSpec } from "./types.ts";

/** 信封形态的字段名。与 logic 四键的 `{"version":1,"commands":[...]}` 风格一致 */
const ENVELOPE_KEY = "models";

/**
 * 解析 models.json 的已解析 JSON。
 *
 * @param raw  `JSON.parse` 的结果（未知形态）
 * @param label 报错文案里的文件名（调用方传 `.modu/models.json` 或带路径的变体）
 * @throws 形态不对时抛错——消息不带路径，由调用方决定要不要拼上下文
 *   （dataProxy 要包成 ProxyError，CLI 要直接打印，种子流程要吞掉降级）。
 */
export function parseModelsFile(raw: unknown, label = "models.json"): ModelSpec[] {
  if (Array.isArray(raw)) return raw as ModelSpec[];
  const models = (raw as Record<string, unknown> | null)?.[ENVELOPE_KEY];
  if (Array.isArray(models)) return models as ModelSpec[];
  throw new Error(`${label} 既不是数组，也没有 ${ENVELOPE_KEY} 数组字段（两种形态：[...] 或 {"version":1,"models":[...]}）`);
}
