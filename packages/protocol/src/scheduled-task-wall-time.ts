export const SCHEDULE_OFFSET_MS = 8 * 60 * 60 * 1_000;

export function scheduledWallDateTime(unixMs: number): string {
  return new Date(unixMs + SCHEDULE_OFFSET_MS).toISOString().slice(0, 19);
}

export function wallTimeToUnix(value: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/u.test(value)) return undefined;
  const normalized = value.length === 16 ? `${value}:00` : value;
  const wall = Date.parse(`${normalized}Z`);
  // 检查 Date 自动进位，所有计划输入和预览统一按固定的东八区墙钟时间解释。
  return Number.isFinite(wall) && new Date(wall).toISOString().slice(0, 19) === normalized
    ? wall - SCHEDULE_OFFSET_MS
    : undefined;
}
