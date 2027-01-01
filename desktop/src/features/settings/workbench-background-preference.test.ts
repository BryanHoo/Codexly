import { beforeEach, describe, expect, it, vi } from "vitest";

const { listNativeCustomBackgrounds, readNativeCustomBackground } =
  vi.hoisted(() => ({
    listNativeCustomBackgrounds: vi.fn(),
    readNativeCustomBackground: vi.fn(),
  }));

vi.mock("../../platform/tauri/app-storage.js", () => ({
  appPreferenceStorage: {},
  listNativeCustomBackgrounds,
  readNativeCustomBackground,
  updateNativeCustomBackgrounds: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string, protocol: string) => protocol + "://localhost/" + path,
}));

import { nativeWallpapers } from "../../platform/tauri/wallpapers.js";
import {
  readWorkbenchBackgroundPreference,
  DEFAULT_WORKBENCH_BACKGROUND,
} from "@codexly/workbench/workbench-background-preference";

describe("custom background assets", () => {
  it("restores a pinned Bing day instead of switching back to today's wallpaper", () => {
    const preference = { ...DEFAULT_WORKBENCH_BACKGROUND, mode: "bing", selectedBingDay: "2026-09-01" };
    expect(readWorkbenchBackgroundPreference({ getItem: () => JSON.stringify({ ...preference, version: 3 }) })).toEqual(preference);
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses controlled asset URLs for stored image previews", async () => {
    listNativeCustomBackgrounds.mockResolvedValue([
      {
        createdAt: 42,
        id: "background-1",
        mediaType: "image/png",
        name: "first.png",
      },
    ]);

    await expect(nativeWallpapers.list()).resolves.toEqual([
      {
        assetUrl: "task-attachment://localhost/v1/system/backgrounds/background-1",
        blob: null,
        createdAt: 42,
        id: "background-1",
        name: "first.png",
      },
    ]);
    expect(readNativeCustomBackground).not.toHaveBeenCalled();
  });

  it("resolves the selected stored image without reading its bytes", async () => {
    listNativeCustomBackgrounds.mockResolvedValue([
      {
        createdAt: 43,
        id: "background-2",
        mediaType: "image/webp",
        name: "second.webp",
      },
    ]);

    await expect(nativeWallpapers.read("background-2")).resolves.toBe(
      "task-attachment://localhost/v1/system/backgrounds/background-2",
    );
    expect(readNativeCustomBackground).not.toHaveBeenCalled();
  });
});
