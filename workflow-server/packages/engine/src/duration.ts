export function parseIsoDuration(value: string): number | null {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value);
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  if (!days && !hours && !minutes && !seconds) return null;
  return (
    Number(days ?? 0) * 86_400_000 +
    Number(hours ?? 0) * 3_600_000 +
    Number(minutes ?? 0) * 60_000 +
    Number(seconds ?? 0) * 1_000
  );
}

export function addIsoDuration(from: Date, duration: string): Date | null {
  const ms = parseIsoDuration(duration);
  if (ms === null) return null;
  return new Date(from.getTime() + ms);
}

/** 工作日判定钩子：返回 false 表示该天（YYYY-MM-DD，UTC）非工作日。 */
export type IsWorkdayFn = (day: string) => boolean;

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** UTC 语义下把日期推进一天（date 键以 UTC 日历日计）。 */
function nextDay(date: Date): Date {
  const next = new Date(date.getTime());
  next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

/** 默认工作日：周一至周五；周末与未说明的特殊日按休息处理。 */
export function defaultIsWorkday(date: Date): boolean {
  const day = date.getUTCDay();
  return day !== 0 && day !== 6;
}

/**
 * 业务日历加时长（轻量版）：总时长换算成天数后，沿工作日逐日推进。
 * 天内精度不处理（小时/分钟部分按整天折算向上取整），非工作日整日跳过。
 * 纯 UTC 语义；租户节假日通过 isWorkday 注入。
 */
export function addIsoDurationWorkdays(
  from: Date,
  duration: string,
  isWorkday: IsWorkdayFn = (day) => defaultIsWorkday(new Date(`${day}T00:00:00Z`)),
): Date | null {
  const ms = parseIsoDuration(duration);
  if (ms === null) return null;
  const totalDays = Math.max(1, Math.ceil(ms / 86_400_000));
  let cursor = new Date(from.getTime());
  let consumed = 0;
  let guard = 0;
  while (consumed < totalDays) {
    cursor = nextDay(cursor);
    guard += 1;
    if (guard > 3660) return null;
    if (isWorkday(dayKey(cursor))) consumed += 1;
  }
  return cursor;
}
