import type { ContentBlock } from "@agentclientprotocol/sdk";
import { fileURLToPath } from "node:url";

export function promptPart(block: ContentBlock) {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "image":
      if (!block.data && !block.uri) throw new Error("图片缺少数据或资源地址");
      return {
        type: "file",
        mime: block.mimeType,
        url: block.data ? `data:${block.mimeType};base64,${block.data}` : block.uri,
      };
    case "resource": {
      const resource = block.resource;
      if ("text" in resource) return { type: "text", text: resource.text };
      const mime = resource.mimeType ?? "application/octet-stream";
      return { type: "file", mime, url: `data:${mime};base64,${resource.blob}` };
    }
    case "resource_link":
      // 目录交给 Agent 的文件工具按需访问，避免 SDK 把目录当作普通附件直接读取。
      if (block.uri.startsWith("file:") && block.uri.endsWith("/"))
        return { type: "text", text: `目录附件路径：${JSON.stringify(fileURLToPath(block.uri))}` };
      return {
        type: "file",
        filename: block.name,
        mime: block.mimeType ?? "application/octet-stream",
        url: block.uri,
      };
    default:
      throw new Error("CodeFree O 不支持此输入内容");
  }
}
