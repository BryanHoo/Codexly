export type WorkbenchBackgroundTone = "dark" | "light";

const EQUAL_BLACK_WHITE_CONTRAST_LUMINANCE = Math.sqrt(1.05 * 0.05) - 0.05;

function getLinearColorChannel(value: number): number {
  const channel = value / 255;
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

export function getBackgroundToneFromPixels(
  pixels: Uint8ClampedArray,
): WorkbenchBackgroundTone | null {
  const luminances: number[] = [];
  for (let offset = 0; offset + 3 < pixels.length; offset += 4) {
    if (pixels[offset + 3] === 0) continue;
    const red = getLinearColorChannel(pixels[offset] ?? 0);
    const green = getLinearColorChannel(pixels[offset + 1] ?? 0);
    const blue = getLinearColorChannel(pixels[offset + 2] ?? 0);
    luminances.push(0.2126 * red + 0.7152 * green + 0.0722 * blue);
  }
  if (luminances.length === 0) return null;

  // 中位数能抑制小面积高光与阴影，阈值取黑白前景对比度相等时的相对亮度。
  luminances.sort((first, second) => first - second);
  const medianLuminance = luminances[Math.floor(luminances.length / 2)] ?? 0;
  return medianLuminance > EQUAL_BLACK_WHITE_CONTRAST_LUMINANCE ? "light" : "dark";
}

export function getMillisecondsUntilNextLocalDay(date: Date): number {
  const nextDay = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
  return Math.max(1_000, nextDay.getTime() - date.getTime() + 1_000);
}

export function getWorkbenchBackgroundBlurRadius(percentage: number): number {
  // UI 使用统一的 0–95% 刻度，预处理半径限制在 20px，控制重新绘制成本。
  return Math.round(((percentage / 95) * 20 + Number.EPSILON) * 100) / 100;
}
