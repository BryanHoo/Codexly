/** 保留仅公布的日期，将带时区的时间及 Unix 时间戳统一为 UTC。 */
export function quotaResetTime(value: unknown, unit: "seconds" | "milliseconds" = "milliseconds") {
  const isDate = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value);
  let timestamp: number;
  if (typeof value === "number" && value > 0) {
    timestamp = value * (unit === "seconds" ? 1000 : 1);
  } else if (
    typeof value === "string" &&
    (isDate ||
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/iu.test(value))
  ) {
    timestamp = Date.parse(value);
  } else {
    return undefined;
  }
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return undefined;
  const iso = date.toISOString();
  return isDate ? (iso.slice(0, 10) === value ? value : undefined) : iso;
}
