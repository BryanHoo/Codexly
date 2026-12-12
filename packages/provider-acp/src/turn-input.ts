import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, open, rm, stat } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  type ContentBlock,
  type PromptCapabilities,
} from "@agentclientprotocol/sdk";
import { imagePreview } from "./image-preview.js";
import type { AgentProviderTurnInput } from "@codexly/core";
import { imageExtensionsByMediaType } from "@codexly/core/historical-attachment-files";
import {
  MAX_AGENT_FILE_BYTES,
  MAX_AGENT_FILE_TOTAL_BYTES,
  MAX_AGENT_IMAGES,
  MAX_AGENT_IMAGE_BYTES,
  MAX_AGENT_IMAGE_TOTAL_BYTES,
  MAX_AGENT_TEXT_BYTES,
} from "@codexly/protocol";

// 外部进程没有协商接收上限的标准字段，按 SDK 默认值给 JSON-RPC 外层留出空间。
const MAX_PROMPT_BYTES = DEFAULT_MAX_MESSAGE_BYTES - 512 * 1024;

async function readImage(path: string, size: number) {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== size) throw new Error("图片在读取期间发生变化");
    // 固定长度读取，防止源文件在 stat 后增长而引发无界分配。
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      const result = await file.read(data, offset, data.length - offset, offset);
      if (!result.bytesRead) throw new Error("图片在读取期间发生变化");
      offset += result.bytesRead;
    }
    return data;
  } finally {
    await file.close();
  }
}

/** 只构造标准 ACP 内容块；文件引用先持久化，不能依赖 Server 在提交后清理的临时上传。 */
export async function createAcpPrompt(
  input: AgentProviderTurnInput,
  capabilities: PromptCapabilities,
  directory: string,
  onRollback?: (cleanup: () => Promise<void>) => void,
  nativeImageFiles = false,
): Promise<ContentBlock[]> {
  if (input.skills.length || input.outputSchema)
    throw new Error("当前 ACP 输入不支持旧技能或结构化输出设置");
  if (input.images.length && !capabilities.image) throw new Error("ACP agent 不支持图片输入");
  if (input.images.length > MAX_AGENT_IMAGES) throw new Error("图片数量超过预算");
  const textBytes =
    Buffer.byteLength(input.text) +
    input.textAttachments.reduce(
      (sum, a) => sum + Buffer.byteLength(a.text) + Buffer.byteLength(a.name),
      0,
    );
  if (textBytes > MAX_AGENT_TEXT_BYTES) throw new Error("文本输入超过预算");
  const prompt: ContentBlock[] = input.text ? [{ type: "text", text: input.text }] : [];
  for (const { name, path } of input.directories ?? []) {
    if (!isAbsolute(path)) throw new Error("目录引用必须使用宿主绝对路径");
    // 目录只引用原路径，权限由 Agent 在访问时处理。
    prompt.push({
      type: "resource_link",
      name,
      uri: pathToFileURL(path.endsWith(sep) ? path : path + sep).href,
    });
  }
  for (const attachment of input.textAttachments)
    prompt.push({ type: "text", text: `${attachment.name}\n${attachment.text}` });
  const imageStart = prompt.length;
  let imageBytes = 0;
  const images = [];
  for (const [index, { path, mediaType }] of input.images.entries()) {
    const info = await stat(path);
    if (!info.isFile() || !info.size || info.size > MAX_AGENT_IMAGE_BYTES)
      throw new Error("图片超过预算或不是普通文件");
    imageBytes += info.size;
    if (imageBytes > MAX_AGENT_IMAGE_TOTAL_BYTES) throw new Error("图片总大小超过预算");
    const extension = imageExtensionsByMediaType[mediaType];
    const target = join(directory, randomUUID() + extension);
    const link = {
      type: "resource_link",
      name: `image-${String(index + 1)}${extension}`,
      mimeType: mediaType,
      uri: pathToFileURL(target).href,
      size: info.size,
    } satisfies ContentBlock;
    prompt.push(link);
    images.push({ path, target, link });
  }
  const saved = new Map<string, string>();
  // 同一次提交内重复选择的附件只保存一份。优先使用写时复制，不能让 Agent 修改历史正文。
  const retain = async (path: string, target: string, size: number) => {
    const cached = saved.get(path);
    if (cached) return cached;
    if (!saved.size) await mkdir(directory, { recursive: true, mode: 0o700 });
    await copyFile(path, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    saved.set(path, target);
    if ((await stat(target)).size !== size) throw new Error("附件在保存期间发生变化");
    return target;
  };
  const cleanup = async () => {
    // 只回收本次生成的唯一文件，不能删除同任务已提交或结果未知的附件。
    await Promise.all(Array.from(saved.values(), (path) => rm(path, { force: true })));
  };
  let fileBytes = 0;
  try {
    for (const file of input.files) {
      const source = await stat(file.path);
      if (!source.isFile() || source.size > MAX_AGENT_FILE_BYTES)
        throw new Error("文件超过预算或不是普通文件");
      fileBytes += source.size;
      if (fileBytes > MAX_AGENT_FILE_TOTAL_BYTES) throw new Error("文件总大小超过预算");
      const path = await retain(file.path, join(directory, randomUUID()), source.size);
      prompt.push({
        type: "resource_link",
        name: file.name,
        mimeType: file.mediaType,
        uri: pathToFileURL(path).href,
        ...(file.continuationSourceTaskId
          ? {
              description:
                "来源任务的历史对话。需要上下文时，请按需读取相关回合，以本轮用户消息为准。",
              size: source.size,
            }
          : {}),
      });
    }
    if (!prompt.length) throw new Error("ACP 输入不能为空");
    // 先扣除所有原图链接和空 image 块，剩余空间只需按 Base64 的 4:3 比例计算。
    const visuals: ContentBlock[] = [];
    let remaining =
      MAX_PROMPT_BYTES - Buffer.byteLength(JSON.stringify(prompt)) - images.length * 64;
    if (!nativeImageFiles && remaining < 0) throw new Error("ACP 输入超过传输预算");
    let encoded = images.reduce((sum, { link }) => sum + Math.ceil(link.size / 3) * 4, 0);
    for (const [i, { path, target, link }] of images.entries()) {
      // 进程内适配器明确把 file: 解析为原生图片附件，不经过 NDJSON，也无需编码。
      const limit = Math.floor(remaining / (images.length - i) / 4) * 3;
      const preview = !nativeImageFiles && encoded > remaining && link.size > limit;
      const data = nativeImageFiles ? undefined : await readImage(path, link.size);
      if (data) {
        const bytes = preview
          ? await imagePreview(data, link.mimeType === "image/png", limit)
          : data;
        const base64 = bytes.toString("base64");
        visuals.push({
          type: "image",
          mimeType: preview ? "image/webp" : link.mimeType,
          data: base64,
        });
        remaining -= base64.length;
        encoded -= Math.ceil(link.size / 3) * 4;
        if (!preview) continue;
      }
      const retained = await retain(path, target, link.size);
      visuals.push({ ...link, uri: pathToFileURL(retained).href });
    }
    prompt.splice(imageStart, images.length, ...visuals);
    // 内部准备成功后交给提交边界管理；后续历史、会话、配置等准备失败仍可回滚。
    onRollback?.(cleanup);
    return prompt;
  } catch (error) {
    await cleanup();
    throw error;
  }
}
