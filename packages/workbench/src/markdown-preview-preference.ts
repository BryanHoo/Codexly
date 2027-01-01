const MARKDOWN_PREVIEW_STORAGE_KEY = "codeagent:workbench:markdown-preview:v1";

export type MarkdownPreviewStorage = Readonly<{
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}>;

type MarkdownPreviewPreference = Readonly<{
  preview: boolean;
  version: 1;
}>;

export function readMarkdownPreviewPreference(
  storage: Pick<MarkdownPreviewStorage, "getItem"> | undefined,
): boolean {
  if (storage === undefined) return false;

  try {
    // 统一沿用宿主已授权的偏好键。浏览器旧值仍能恢复，用户下次切换后以新键为准。
    const raw =
      storage.getItem(MARKDOWN_PREVIEW_STORAGE_KEY) ??
      storage.getItem("codexly:workbench:markdown-preview:v1");
    const value: unknown = JSON.parse(raw ?? "null");
    return isMarkdownPreviewPreference(value) ? value.preview : false;
  } catch {
    return false;
  }
}

export function writeMarkdownPreviewPreference(
  preview: boolean,
  storage: Pick<MarkdownPreviewStorage, "setItem"> | undefined,
): void {
  if (storage === undefined) return;

  const preference: MarkdownPreviewPreference = { preview, version: 1 };
  try {
    storage.setItem(MARKDOWN_PREVIEW_STORAGE_KEY, JSON.stringify(preference));
  } catch {
    // 配额不足或隐私模式禁止写入时，不阻断当前页面切换。
  }
}

function isMarkdownPreviewPreference(value: unknown): value is MarkdownPreviewPreference {
  if (typeof value !== "object" || value === null) return false;

  const candidate = value as Partial<MarkdownPreviewPreference>;
  return candidate.version === 1 && typeof candidate.preview === "boolean";
}
