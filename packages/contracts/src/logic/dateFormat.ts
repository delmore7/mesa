/**
 * 日期格式化（P1）：把 epoch-ns / ISO 串 / 日期串统一成 `YYYY-MM-DD` 等展示串。
 *
 * 为什么需要独立原语：MBEL 的 `date()` 只产出 epoch-ns，内核没有反向格式化算子；
 * 甘特改期、按日汇总、提醒模板都需要「把时间点变成日期串」，不能在 spec 里手拼。
 * 这里只做**纯函数**：无 IO、无时区数据库，时区走 Intl（IANA 名）。
 *
 * 输入口径：
 *  - number / 数字串：>= 1e15 视为 epoch-ns，>= 1e12 视为 epoch-ms，其余视为 epoch 秒；
 *  - ISO 串：`new Date()` 可解析即可；
 *  - `YYYY-MM-DD`：原样返回（已是指定日期的日期部分）。
 *
 * 输出：pattern 支持 YYYY / MM / DD / HH / mm / ss（缺省 `YYYY-MM-DD`）。
 * 非法输入返回 undefined，由调用方决定报错还是跳过（不静默给当天）。
 */
export interface DateFormatInput {
  from: unknown;
  pattern?: string;
  /** IANA 时区，如 Asia/Shanghai；缺省服务器本地时区 */
  tz?: string;
}

export function formatDateValue(input: DateFormatInput): string | undefined {
  const raw = input.from;
  if (raw === null || raw === undefined || raw === "") return undefined;

  let date: Date | undefined;
  let dateOnly: string | undefined;
  if (typeof raw === "number" || (typeof raw === "string" && /^-?\d+(\.\d+)?$/.test(raw.trim()))) {
    const numeric = Number(raw);
    if (!Number.isFinite(numeric)) return undefined;
    const ms = Math.abs(numeric) >= 1e15 ? numeric / 1e6 : Math.abs(numeric) >= 1e12 ? numeric : numeric * 1000;
    date = new Date(ms);
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      dateOnly = trimmed;
    } else {
      date = new Date(trimmed);
    }
  }

  if (dateOnly !== undefined) {
    return applyPattern(dateOnly, input.pattern);
  }
  if (!date || Number.isNaN(date.getTime())) return undefined;

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: input.tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  const year = pick("year");
  const month = pick("month");
  const day = pick("day");
  const hour = pick("hour") === "24" ? "00" : pick("hour");
  const minute = pick("minute");
  const second = pick("second");
  return applyPattern(`${year}-${month}-${day} ${hour}:${minute}:${second}`, input.pattern);
}

function applyPattern(value: string, pattern?: string): string {
  const [datePart = "", timePart = ""] = value.split(" ");
  const [year = "", month = "", day = ""] = datePart.split("-");
  const [hour = "", minute = "", second = ""] = timePart.split(":");
  const resolved = pattern ?? "YYYY-MM-DD";
  return resolved
    .replaceAll("YYYY", year)
    .replaceAll("MM", month)
    .replaceAll("DD", day)
    .replaceAll("HH", hour)
    .replaceAll("mm", minute)
    .replaceAll("ss", second);
}

function partsOf(input: DateFormatInput): { year: number; month: number; day: number; hour: number; minute: number; second: number } | undefined {
  const raw = input.from;
  if (raw === null || raw === undefined || raw === "") return undefined;
  let date: Date;
  if (typeof raw === "number" || (typeof raw === "string" && /^-?\d+(\.\d+)?$/.test(raw.trim()))) {
    const numeric = Number(raw);
    if (!Number.isFinite(numeric)) return undefined;
    const ms = Math.abs(numeric) >= 1e15 ? numeric / 1e6 : Math.abs(numeric) >= 1e12 ? numeric : numeric * 1000;
    date = new Date(ms);
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const [year, month, day] = trimmed.split("-").map(Number);
      return { year: year!, month: month!, day: day!, hour: 0, minute: 0, second: 0 };
    }
    date = new Date(trimmed);
  } else {
    return undefined;
  }
  if (Number.isNaN(date.getTime())) return undefined;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: input.tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  return {
    year: Number(pick("year")),
    month: Number(pick("month")),
    day: Number(pick("day")),
    hour: Number(pick("hour") === "24" ? "00" : pick("hour")),
    minute: Number(pick("minute")),
    second: Number(pick("second")),
  };
}

export function dateAddValue(input: DateFormatInput & { days?: number; months?: number }): string | undefined {
  const parts = partsOf(input);
  if (!parts) return undefined;
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second));
  if (input.months) date.setUTCMonth(date.getUTCMonth() + input.months);
  if (input.days) date.setUTCDate(date.getUTCDate() + input.days);
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mm = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  return applyPattern(`${y}-${m}-${d} ${hh}:${mm}:${ss}`, input.pattern);
}

export function dateDiffValue(input: { from: unknown; to: unknown; tz?: string }): number | undefined {
  const a = partsOf({ from: input.from, tz: input.tz });
  const b = partsOf({ from: input.to, tz: input.tz });
  if (!a || !b) return undefined;
  const left = Date.UTC(a.year, a.month - 1, a.day);
  const right = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((right - left) / 86_400_000);
}
