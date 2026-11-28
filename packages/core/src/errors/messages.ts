/**
 * 错误码 → 人话的统一映射（**单一映射源**；清 P2「错误码无人话映射层」）。
 *
 * 线格式约定（modu-server/main.ts）：代理与命令通道的业务错误序列化为
 * `{ "error": "<CODE>：<细节>" }` + HTTP 状态码——错误码**嵌在 message 文本**里
 * （先例：CURSOR_UNSUPPORTED_UPSTREAM / VALUE_INVALID / AGGREGATE_UNSUPPORTED_UPSTREAM
 * 都是消费方按码子串匹配的）。因此这里的判据同样是「message 含码」，不假想第二个字段。
 *
 * 为什么必须是**一个文件**：VERSION_CONFLICT（v2.11 ⑤ 页面级乐观锁）的消费者有
 * spec 渲染器（DataForm → resource.update）、GenericForm（useFormSubmit）与未来的
 * 其它写通道。每页各写一份映射，副本迟早漂移——同一故障在两个页面给出两句不同的话，
 * 用户无法建立「这句话 = 发生了什么」的条件反射。界面、门禁、文档一律读本文件。
 *
 * 纯模块：零 import（连 proxyProvider 都不依赖），Node 可直接加载断言文案，
 * 不为验证把 React/antd 拖进验证链（与 proxyProvider.ts 的 EMBED_CELL_TEXT 同纪律）。
 */

/** 已知错误码的人话文案（键 = 服务端 message 里嵌入的码） */
export const ERROR_CODE_COPY: Record<string, string> = {
  /** 乐观锁不符（409）：本次写**没有生效**，文案必须说清是别人改了、不是操作失败 */
  VERSION_CONFLICT: "数据已被他人修改，请刷新后重试",
  /** 模型声明了 optimisticLock 但请求没携带 expected_version（422）：页面接线缺陷，对用户给出口、对开发者点名 */
  VERSION_REQUIRED: "保存请求缺少行版本号，无法安全写入——请刷新页面后重试；若反复出现，是该页面未接乐观锁（optimisticLock），请联系开发者",
  /** CAS 目标行已不存在（404）：与版本冲突分开，「被删了」重试也救不回来 */
  ROW_NOT_FOUND: "该记录已不存在（可能已被删除），请刷新后重试",
  /** 模型未声明 optimisticLock 却要求版本写（422）：防「以为有保护」 */
  CAS_NOT_DECLARED: "该资源未开启乐观锁（optimisticLock），不支持按版本号写入",
  /** 乐观锁只在本机项目库通道实现（422，铁律 7 的通道边界） */
  CAS_UNSUPPORTED_UPSTREAM: "该数据源通道不支持乐观锁写（版本号只在本机项目库通道实现）",
};

/**
 * 乐观锁冲突的标准人话（v2.11 ⑤ 的门禁断言对象）。
 * 从 ERROR_CODE_COPY 取而不是另写一份——「文案只在一处」正是本模块的存在理由。
 */
export const VERSION_CONFLICT_MESSAGE = ERROR_CODE_COPY.VERSION_CONFLICT;

/** 错误 → 原始消息文本（Error / 对象 / 任意值都收敛成可读串，行为与旧内联逻辑一致） */
export function errorMessageText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) return JSON.stringify(error);
  return String(error ?? "");
}

/** 错误 → 命中的已知错误码（未命中 = undefined；只认第一个包含的码） */
export function errorCodeOf(error: unknown): string | undefined {
  const message = errorMessageText(error);
  for (const code of Object.keys(ERROR_CODE_COPY)) {
    if (message.includes(code)) return code;
  }
  return undefined;
}

/**
 * 错误 → 该弹给人的那句话。
 *
 * 命中已知码 → 给该码的人话（细节留在控制台/日志里，不打扰用户）；
 * 未命中 → 原样返回消息文本（宁可不修饰，不吞掉未知错误——吞了就成了「失败但无痕」）。
 */
export function readableErrorMessage(error: unknown): string {
  const code = errorCodeOf(error);
  return code !== undefined ? ERROR_CODE_COPY[code] : errorMessageText(error);
}

// ---- 平台/规格层问题标记（business-logic.md §3.2.4 反馈通道分界） ----

const PLATFORM_ISSUE_KEY = "moduPlatformIssue";

/**
 * 标记一个错误为「平台/规格层问题」（写门禁拒绝、$expr/spec 形状错误、provider 装配缺失）。
 * renderer 的 onError 据此把这类错误分流到浏览器 console（业务用户无行动能力，排障属于实施人员），
 * 不再往业务界面弹平台术语；未打标的错误（命令业务拒绝、保存失败等用户动作结果）保持页面 toast。
 */
export function platformIssue(error: unknown): Error {
  const e = error instanceof Error ? error : new Error(errorMessageText(error));
  Object.defineProperty(e, PLATFORM_ISSUE_KEY, { value: true, enumerable: false, configurable: true });
  return e;
}

/** 该错误是否为平台/规格层问题（platformIssue 打标的） */
export function isPlatformIssue(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as Record<string, unknown>)[PLATFORM_ISSUE_KEY] === true;
}
