import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";
import { useWorkbenchBackgroundDraft } from "@codexly/workbench/use-workbench-background-draft";
import { configureDevicePreferences } from "@codexly/frontend-core/device-preferences";
import { nativeWallpapers } from "../../../platform/tauri/wallpapers.js";
import { appPreferenceStorage } from "../../../platform/tauri/app-storage.js";
import { DEFAULT_WORKBENCH_BACKGROUND, WallpaperStorageContext } from "@codexly/workbench/workbench-background-preference";

const storage = vi.hoisted(() => ({ listNativeCustomBackgrounds: vi.fn(), updateNativeCustomBackgrounds: vi.fn(), getItem: vi.fn(), setItem: vi.fn() }));
vi.mock("../../../platform/tauri/app-storage.js", () => ({ appPreferenceStorage: { getItem: storage.getItem, setItem: storage.setItem }, listNativeCustomBackgrounds: storage.listNativeCustomBackgrounds, updateNativeCustomBackgrounds: storage.updateNativeCustomBackgrounds }));
vi.mock("../../../platform/native-asset-url.js", () => ({ nativeResourceBase: () => "", buildNativeBackgroundUrl: (path: string) => path }));

configureDevicePreferences(appPreferenceStorage);
function Harness() {
  const draft = useWorkbenchBackgroundDraft();
  return <><button disabled={draft.isLoading || draft.isSavingImages} onClick={() => draft.removeCustomBackgroundImage("image-1")}>delete</button><button onClick={() => draft.setBackground({ ...draft.background, overlayOpacity: 37 })}>adjust</button><button onClick={draft.retrySave}>retry</button><span>{draft.status}</span><output>{draft.background.mode}:{draft.background.overlayOpacity}:{draft.customImages.length}</output></>;
}

describe("wallpaper persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storage.getItem.mockReturnValue(JSON.stringify({ ...DEFAULT_WORKBENCH_BACKGROUND, mode: "custom", selectedCustomImageId: "image-1", version: 3 }));
    storage.listNativeCustomBackgrounds.mockResolvedValue([{ id: "image-1", name: "landscape.jpg", createdAt: 0, mediaType: "image/jpeg" }]);
    storage.updateNativeCustomBackgrounds.mockResolvedValue(undefined);
  });

  it("retains the original selection after a failed write and can retry the same deletion", async () => {
    storage.updateNativeCustomBackgrounds.mockRejectedValueOnce(new Error("write failed"));
    await using screen = await render(<WallpaperStorageContext value={nativeWallpapers}><Harness /></WallpaperStorageContext>);
    await screen.getByRole("button", { name: "delete" }).click();
    await expect.element(screen.getByText("error")).toBeVisible();
    await expect.element(screen.getByText("custom:60:1")).toBeVisible();
    expect(storage.setItem).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "retry" }).click();
    await expect.element(screen.getByText("none:60:0")).toBeVisible();
  });

  it("persists deleting the last image and keeps adjustments made during deletion", async () => {
    let finish!: () => void;
    storage.updateNativeCustomBackgrounds.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    await using screen = await render(<WallpaperStorageContext value={nativeWallpapers}><Harness /></WallpaperStorageContext>);
    await expect.element(screen.getByRole("button", { name: "delete" })).toBeEnabled();
    await screen.getByRole("button", { name: "delete" }).click();
    await screen.getByRole("button", { name: "adjust" }).click();
    expect(storage.setItem).toHaveBeenCalledWith("codexly.workbench-background-preference", expect.stringContaining('"overlayOpacity":37'));
    finish();
    await expect.element(screen.getByText("none:37:0")).toBeVisible();
    expect(storage.updateNativeCustomBackgrounds).toHaveBeenCalledWith(["image-1"], []);
    expect(JSON.parse(storage.setItem.mock.calls.at(-1)![1] as string)).toMatchObject({ mode: "none", selectedCustomImageId: null, overlayOpacity: 37 });
  });
});
