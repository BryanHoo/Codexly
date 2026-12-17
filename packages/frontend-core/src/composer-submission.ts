type AttachmentModalityInput = Readonly<{
  kind: string;
  mediaType: string;
  name: string;
}>;

export function findUnsupportedInputModality(
  attachments: readonly AttachmentModalityInput[],
  inputModalities: readonly string[] | undefined,
): "audio" | "image" | undefined {
  // 自定义 /models 目录允许省略输入能力，缺省表示未知，交由供应商校验。
  // 只有明确声明的能力列表才用于拦截，避免发送前抛出异常且没有任何界面反馈。
  if (inputModalities === undefined) return undefined;
  for (const attachment of attachments) {
    if (attachment.kind === "image" && !inputModalities.includes("image")) {
      return "image";
    }
    const isAudio =
      attachment.mediaType.startsWith("audio/") ||
      /\.(?:m4a|mp3|ogg|wav|webm)$/iu.test(attachment.name);
    if (isAudio && !inputModalities.includes("audio")) {
      return "audio";
    }
  }
  return undefined;
}

export function promptInputError(
  goal: boolean,
  text: string,
  files: readonly AttachmentModalityInput[],
  skillCount: number,
  modalities: readonly string[] | undefined,
) {
  if (goal) {
    if (!text) return "composer.goalObjectiveRequired";
    // 与原生字符计数一致，代理对只计一次，超长输入无需展开整段文本。
    if (text.length > 8000 || (text.length > 4000 && Array.from(text).length > 4000))
      return "composer.goalObjectiveTooLong";
    if (files.length || skillCount) return "composer.goalStructuredInputUnsupported";
  }
  const unsupported = findUnsupportedInputModality(files, modalities);
  if (unsupported === "image") return "composer.modelImageInputUnsupported";
  if (unsupported === "audio") return "composer.modelAudioInputUnsupported";
}

// 草稿保存和发送可同时请求同一附件。切换任务后，旧请求不得清掉新作用域的上传。
export async function uploadOnce<T>(
  pending: Map<string, Promise<T>>,
  id: string,
  upload: () => Promise<T>,
): Promise<T> {
  const existing = pending.get(id);
  if (existing) return existing;
  const promise = upload();
  pending.set(id, promise);
  try {
    return await promise;
  } finally {
    if (pending.get(id) === promise) pending.delete(id);
  }
}
