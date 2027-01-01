import { describe, expect, it, vi } from "vitest";

import { bingWallpaperUrl } from "@codexly/client/runtime/workbench-background";
import {
  drawPreprocessedWallpaper,
  getPhysicalWallpaperSize,
  getWallpaperCoverRect,
} from "@codexly/workbench/workbench-wallpaper-processing";

it("壁纸只通过受限资源入口按日期读取", () => {
  expect(bingWallpaperUrl("2026-08-25", true, "task-attachment://localhost")).toBe("task-attachment://localhost/v1/workbench-background/bing/image?day=2026-08-25&thumbnail=true");
  expect(bingWallpaperUrl(null,false,"task-attachment://localhost",new Date(2026,7,25))).toBe("task-attachment://localhost/v1/workbench-background/bing?day=2026-08-25");
});

describe("Workbench wallpaper preprocessing", () => {
  it("converts the logical viewport to complete physical pixels", () => {
    expect(getPhysicalWallpaperSize(1280.25, 720.2, 2)).toEqual({
      height: 1441,
      width: 2561,
    });
  });

  it("expands the cover drawing outside the canvas for blur sampling", () => {
    expect(getWallpaperCoverRect(1920, 1080, 1000, 1000, 40)).toEqual({
      height: 1080,
      width: 1920,
      x: -460,
      y: -40,
    });
  });

  it("draws the wallpaper once at physical size with a physical blur radius", async () => {
    const filters: string[] = [];
    const drawImage = vi.fn();
    const context = {
      drawImage,
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "low",
      get filter() {
        return filters.at(-1) ?? "none";
      },
      set filter(value: string) {
        filters.push(value);
      },
    };
    const canvas = {
      getContext: vi.fn(() => context),
      height: 0,
      width: 0,
    } as unknown as HTMLCanvasElement;
    const image = {
      naturalHeight: 1080,
      naturalWidth: 1920,
    } as HTMLImageElement;

    expect(
      await drawPreprocessedWallpaper(canvas, image, { height: 1000, width: 2000 }, 10, 2),
    ).toBe(true);
    expect(canvas.width).toBe(2000);
    expect(canvas.height).toBe(1000);
    expect(filters).toContain("blur(20px)");
    expect(filters.at(-1)).toBe("none");
    expect(drawImage).toHaveBeenCalledOnce();
  });
});
