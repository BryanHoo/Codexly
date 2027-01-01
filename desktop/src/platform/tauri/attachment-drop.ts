import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";
import { type AgentAttachmentUploadResponse } from "@codexly/protocol";
import type { NativeAttachmentDrop } from "@codexly/ui/agent/prompt-input";

type Listener = Parameters<NativeAttachmentDrop["subscribe"]>[0];
const listeners = new Set<Listener>();
let registration: Promise<() => void> | undefined;

async function subscribe(listener: Listener): Promise<() => void> {
  // 普通浏览器预览不注册原生事件，也不引入额外轮询。
  if (!isTauri()) return () => undefined;
  listeners.add(listener);
  registration ??= getCurrentWebview().onDragDropEvent(
    ({ payload }: { payload: DragDropEvent }) => {
      const event =
        payload.type === "leave"
          ? { type: "leave" as const }
          : {
              type: payload.type,
              // Tauri 返回物理像素；DOM 命中测试使用 CSS 像素，需兼容高 DPI 与窗口缩放。
              x: payload.position.x / window.devicePixelRatio,
              y: payload.position.y / window.devicePixelRatio,
              paths: "paths" in payload ? payload.paths : [],
            };
      for (const receive of listeners) receive(event);
    },
  );
  try {
    const unlisten = await registration;
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        unlisten();
        registration = undefined;
      }
    };
  } catch (error) {
    listeners.delete(listener);
    if (listeners.size === 0) registration = undefined;
    throw error;
  }
}

export function createNativeAttachmentDrop(
  client: {
    getProjectAttachmentUrl: (projectId: string, id: string) => string;
    importHostAttachment: (
      projectId: string,
      kind: "auto",
      path: string,
    ) => Promise<AgentAttachmentUploadResponse>;
  },
  projectId: string,
): NativeAttachmentDrop {
  return {
    subscribe,
    async importPath(path) {
      const { attachment } = await client.importHostAttachment(projectId, "auto", path);
      return {
        ...attachment,
        attachment,
        source: "host",
        previewUrl:
          attachment.kind === "image"
            ? client.getProjectAttachmentUrl(projectId, attachment.id)
            : "",
      };
    },
  };
}
