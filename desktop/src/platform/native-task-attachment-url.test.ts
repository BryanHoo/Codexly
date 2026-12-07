import { describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string, protocol = "asset") =>
    `${protocol}://localhost/${encodeURIComponent(path)}`,
}));
import { buildNativeTaskAttachmentUrl } from "./native-asset-url.js";

describe("native task attachment URL", () => {
  it.each([
    "history-abc",
    `queue-8b02a7fd-904c-4c27-9fde-71099074afdf-history-${"a".repeat(64)}`,
  ])("routes ACP attachment %s through the scoped download protocol", (attachmentId) => {
    const url = new URL(buildNativeTaskAttachmentUrl("项目 空格", "task-1", attachmentId));
    expect(url.protocol).toBe("task-attachment:");
    expect(url.searchParams.get("projectId")).toBe("项目 空格");
    expect(url.searchParams.get("taskId")).toBe("task-1");
    expect(url.searchParams.get("attachmentId")).toBe(attachmentId);
    expect(url.searchParams.get("acp")).toBe("1");
  });
  it("preserves native Codex paths and optimistic blob previews", () => {
    expect(buildNativeTaskAttachmentUrl("p", "t", "/tmp/image.png")).toBe(
      "asset://localhost/%2Ftmp%2Fimage.png",
    );
    expect(buildNativeTaskAttachmentUrl("p", "t", "blob:preview")).toBe("blob:preview");
  });
});
