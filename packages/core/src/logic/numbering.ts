/**
 * 业务号码模板（编号规则 / 序号管理）：解析、周期切分、格式化。
 *
 * ## 为什么单独一个文件
 *
 * 「单号长什么样」是纯字符串问题，与「谁的计数器、在什么事务里加一」是两件事。
 * 把前半件做成无副作用的纯函数，就能同时被三处复用而不产生第二套语义：
 *   - 设计期校验（`check` / `validateLogic` 拒绝非法模板，不等运行期才发现）；
 *   - 命令执行（`persist` 的 `kind:"sequence"` 运行期格式化）；
 *   - 页面预览（配置规则时即时看到示例号，而不是让实施手写一个可能写错的 `example`）。
 *
 * ## 模板词汇（封闭集合，故意很小）
 *
 * | token | 含义 | 例 |
 * |---|---|---|
 * | `YYYY` | 四位年 | 2026 |
 * | `YY` | 两位年 | 26 |
 * | `MM` | 两位月 | 11 |
 * | `DD` | 两位日 | 12 |
 * | `HH` | 两位小时（24 小时制） | 09 |
 * | `mm` | 两位分钟 | 05 |
 * | `#`（连续 N 个） | 序号，N = 补零位数 | `###` → 007 |
 *
 * 其余字符原样保留（`-` `_` `.` `/` 与字母前缀等）。模板**必须恰好含一段 `#`**，
 * 否则「号里没有序号」或「两个序号各涨各的」都无法定义，直接在解析期拒绝。
 *
 * ## 重置周期由模板自己推导（不另配一个字段）
 *
 * 出 `HH` → 按小时（`mm` 只影响号面，不额外分桶）；出 `DD` → 按日；无 `DD` 有 `MM` → 按月；只有年 → 按年；全无 → 永不清零。
 * 这条推导与原型里那批规则逐条吻合（`CY-##` 永续、`SP-YYYYMMDD-###` 按日、
 * `BG-YYYYMM-##` 按月、`RW-YYYY-####` 按年），所以配置里不必写两份可能互相矛盾的声明。
 *
 * ## 时区
 *
 * 日期类 token（含 `HH` / `mm`）与周期切分一律按**服务器本地时区**（`getFullYear()`
 * 一族），与「业务日 0 点切分」的常识一致。纯日期字符串 `"2026-11-12"` 按字面解析成
 * 本地零点，不走 `new Date(string)` 的 UTC 解释——那在西半球会让号码掉一天。
 * 无时区后缀的 `"2026-12-03T08:00:00"` 同理按本地时刻解析，`HH` 不会变成 UTC 小时。
 */

/** 重置周期：由模板里的日期 token 推导 */
export type NumberPeriod = "hour" | "day" | "month" | "year" | "none";

/** 解析后的模板（保留原文，便于报错与审计） */
export interface NumberFormat {
  template: string;
  /** `#` 段的位数（补零宽度） */
  digits: number;
  period: NumberPeriod;
  hasYear4: boolean;
  hasYear2: boolean;
  hasMonth: boolean;
  hasDay: boolean;
  hasHour: boolean;
  hasMinute: boolean;
}

export type ParseResult = { ok: true; format: NumberFormat } | { ok: false; error: string };

/** 单个 token 的最大位数（`##########` 已远超任何业务量；再长说明模板写错了） */
const MAX_DIGITS = 12;

/**
 * 解析模板。失败时给**一句能直接改的话**（"模板里没有 # 段"比 "invalid format" 有用）。
 */
export function parseNumberFormat(template: unknown): ParseResult {
  if (typeof template !== "string") {
    return { ok: false, error: `号码模板必须是字符串，实际 ${template === null ? "null" : typeof template}` };
  }
  const text = template.trim();
  if (text === "") return { ok: false, error: "号码模板为空" };

  let digits = 0;
  let hashSegments = 0;
  let hasYear4 = false;
  let hasYear2 = false;
  let hasMonth = false;
  let hasDay = false;
  let hasHour = false;
  let hasMinute = false;

  let index = 0;
  while (index < text.length) {
    const rest = text.slice(index);
    if (rest.startsWith("YYYY")) {
      hasYear4 = true;
      index += 4;
      continue;
    }
    if (rest.startsWith("YY")) {
      hasYear2 = true;
      index += 2;
      continue;
    }
    if (rest.startsWith("MM")) {
      hasMonth = true;
      index += 2;
      continue;
    }
    if (rest.startsWith("DD")) {
      hasDay = true;
      index += 2;
      continue;
    }
    if (rest.startsWith("HH")) {
      hasHour = true;
      index += 2;
      continue;
    }
    // 分钟用小写 mm：大写的 MM 已是月份，两者只差大小写（模板字符串区分大小写）。
    // 之前没有这个 token，`mm` 会原样落进号面（YP-2026120300mm-001）——号面看起来
    // 像模板错误，实际是词汇表缺一项。
    if (rest.startsWith("mm")) {
      hasMinute = true;
      index += 2;
      continue;
    }
    if (rest.startsWith("#")) {
      // 连续 # 段：一段就是一个序号位宽；出现两段 = 两个序号，无法定义谁涨
      let run = 0;
      while (text[index + run] === "#") run += 1;
      hashSegments += 1;
      digits = run;
      index += run;
      continue;
    }
    // 其余字符原样留在模板里（渲染时按位置输出，解析时不关心是什么）
    index += 1;
  }

  if (hashSegments === 0) {
    return { ok: false, error: `模板 ${text} 里没有 # 段——号里没有序号，无法发号` };
  }
  if (hashSegments > 1) {
    return { ok: false, error: `模板 ${text} 里有多段 #（共 ${hashSegments} 段）——只允许一段序号，否则无法定义哪段递增` };
  }
  if (digits > MAX_DIGITS) {
    return { ok: false, error: `序号位数 ${digits} 超过上限 ${MAX_DIGITS}（模板 ${text}）` };
  }
  if (hasDay && !hasMonth) {
    return { ok: false, error: `模板 ${text} 有 DD 却没有 MM——日期不完整` };
  }
  if (hasHour && !hasDay) {
    return { ok: false, error: `模板 ${text} 有 HH 却没有 DD——时间不完整` };
  }
  if (hasMinute && !hasHour) {
    return { ok: false, error: `模板 ${text} 有 mm 却没有 HH——时间不完整` };
  }
  if ((hasHour || hasDay || hasMonth) && !hasYear4 && !hasYear2) {
    return { ok: false, error: `模板 ${text} 有时间却没有年份——重置周期的年界不成立` };
  }

  const period: NumberPeriod = hasHour ? "hour" : hasDay ? "day" : hasMonth ? "month" : hasYear4 || hasYear2 ? "year" : "none";
  return { ok: true, format: { template: text, digits, period, hasYear4, hasYear2, hasMonth, hasDay, hasHour, hasMinute } };
}

const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

/** 业务日期解析：纯日期按本地零点；其余交给 Date；非法返回 undefined（调用方决定报错） */
export function parseBusinessDate(raw: unknown): Date | undefined {
  if (raw === undefined || raw === null || raw === "") return new Date();
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? undefined : raw;
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) {
    const parsed = new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/**
 * 周期键：同一个键共用一个计数器。
 *
 * 键里带 `|` 分隔，是为了让「同一规则的不同周期」天然落成不同的行——而不是靠
 * 「每日清一次计数器」那种需要定时任务配合、漏跑一次就重号的方案。
 */
export function periodKeyOf(format: NumberFormat, at: Date): string {
  switch (format.period) {
    case "hour":
      return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}${pad(at.getHours())}`;
    case "day":
      return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}`;
    case "month":
      return `${at.getFullYear()}${pad(at.getMonth() + 1)}`;
    case "year":
      return String(at.getFullYear());
    case "none":
      return "all";
  }
}

/**
 * 计数器行的键：`规则|周期`。
 *
 * 为什么规则标识要进键：改模板（`CY-##` → `CY-####`）不应该把序列重置回 1——
 * 原型口径是「修改仅对新建单据生效；已占用号码永不复用」。模板换了、序列延续，
 * 号码唯一性再由发号台账的唯一约束兜底。
 */
export function counterKeyOf(rule: string, period: string): string {
  return `${rule}|${period}`;
}

/** 按模板渲染号码；序号超出位数时不截断（宁可长一号，也不给出一个会撞车的短号） */
export function renderNumber(format: NumberFormat, at: Date, seq: number): string {
  const year4 = String(at.getFullYear());
  const year2 = year4.slice(-2);
  const month = pad(at.getMonth() + 1);
  const day = pad(at.getDate());
  const hour = pad(at.getHours());
  const minute = pad(at.getMinutes());
  const serial = String(seq).padStart(format.digits, "0");
  let output = "";
  let index = 0;
  const text = format.template;
  while (index < text.length) {
    const rest = text.slice(index);
    if (rest.startsWith("YYYY")) {
      output += year4;
      index += 4;
      continue;
    }
    if (rest.startsWith("YY")) {
      output += year2;
      index += 2;
      continue;
    }
    if (rest.startsWith("MM")) {
      output += month;
      index += 2;
      continue;
    }
    if (rest.startsWith("DD")) {
      output += day;
      index += 2;
      continue;
    }
    if (rest.startsWith("HH")) {
      output += hour;
      index += 2;
      continue;
    }
    if (rest.startsWith("mm")) {
      output += minute;
      index += 2;
      continue;
    }
    if (rest.startsWith("#")) {
      let run = 0;
      while (text[index + run] === "#") run += 1;
      output += serial;
      index += run;
      continue;
    }
    output += text[index];
    index += 1;
  }
  return output;
}

/**
 * 示例号（配置预览用）：序号取 1。
 *
 * 页面里配置模板时即时渲染，替代原型里那列手填的「示例」——手填示例迟早与模板不一致，
 * 而「示例和实际发出来的号不一样」是最容易让人不信任编号规则的细节。
 */
export function sampleNumber(template: unknown, at?: Date): string | undefined {
  const parsed = parseNumberFormat(template);
  if (!parsed.ok) return undefined;
  return renderNumber(parsed.format, at ?? new Date(), 1);
}
