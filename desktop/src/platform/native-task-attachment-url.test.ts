import { describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string, protocol = "asset") =>
    `${protocol}://localhost/${encodeURIComponent(path)}`,
}));
import {nativeResourceBase} from "./native-asset-url.js";
import {CodexlyClient} from "@codexly/client";
const client = new CodexlyClient({resourceBaseUrl:nativeResourceBase});

describe("native task attachment URL", () => {
  it.each([
    "history-abc",
    `queue-8b02a7fd-904c-4c27-9fde-71099074afdf-history-${"a".repeat(64)}`,
  ])("routes ACP attachment %s through the scoped download protocol", (attachmentId) => {
    const url = new URL(client.getTaskAttachmentUrl("项目 空格", "task-1", attachmentId));
    expect(url.protocol).toBe("task-attachment:");
    expect(url.pathname).toBe("/v1/projects/"+encodeURIComponent("项目 空格")+"/tasks/task-1/attachments/"+attachmentId);
    expect(url.search).toBe("");
  });
  it("旧记录中的路径和伪造协议只能作为标识符，不能直接打开本地文件", () => {
    for(const id of ["/tmp/image.png","blob:preview","file:///tmp/image.png"]) {
      expect(client.getTaskAttachmentUrl("p","t",id)).toBe("task-attachment://localhost/v1/projects/p/tasks/t/attachments/"+encodeURIComponent(id));
    }
  });
});
