function formatDatePart(value: number): string {
  return String(value).padStart(2, "0");
}

export function bingWallpaperUrl(
  day: string | null,
  thumbnail = false,
  base = "",
  now = new Date(),
): string {
  const path = base + "/v1/workbench-background/bing";
  if (day !== null)
    return path + "/image?day=" + encodeURIComponent(day) + "&thumbnail=" + String(thumbnail);
  const date = [
    String(now.getFullYear()),
    formatDatePart(now.getMonth() + 1),
    formatDatePart(now.getDate()),
  ].join("-");
  return path + "?day=" + date;
}

export function bingImageQuery(day: string | null | undefined, thumbnail: boolean, base = "") {
  return {
    queryKey: ["bing-wallpaper", day, thumbnail],
    queryFn: () => Promise.resolve(bingWallpaperUrl(day ?? null, thumbnail, base)),
    enabled: day !== undefined,
    staleTime: day === null ? 60 * 60_000 : Infinity,
  };
}
