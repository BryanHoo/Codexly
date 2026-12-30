import { notificationGuidance } from "@codexly/frontend-core/action-feedback";
import { writeClipboardText } from "@codexly/frontend-core/clipboard";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { hostFilePath } from "@codexly/frontend-core/host-path";
import { Button } from "./button.js";
import { toast } from "./notifications.js";

function copyPathAction(path: string, language: string) {
  const zh = !language.startsWith("en");
  return {
    label: zh ? "复制路径" : "Copy path",
    onClick: () => {
      void writeClipboardText(path).then(
        () => toast.success(zh ? "已复制文件路径" : "File path copied"),
        () =>
          toast.error(zh ? "复制失败，请手动复制路径" : "Copy the path manually", {
            description: path,
          }),
      );
    },
  };
}

export function CopyFilePathButton({
  path,
  language,
}: Readonly<{ path: string; language: string }>) {
  const copy = copyPathAction(path, language);
  return (
    <Button type="button" size="sm" variant="outline" onClick={copy.onClick}>
      {copy.label}
    </Button>
  );
}

export function projectOpenErrorHandler(
  rootPath: string | undefined,
  language: string,
  errorMessage: (error: unknown) => string,
) {
  return (error: unknown, { path }: { path: string | undefined }) => {
    const message = notificationGuidance(error, language) ?? errorMessage(error);
    if (!path) {
      toast.error(message);
      return;
    }
    // 只展示用户点过的引用和当前任务已知的根目录，不从错误详情中提取宿主私有路径。
    const target = hostFilePath(rootPath, path) ?? path;
    toast.error(message, {
      description: formatDisplayPath(target),
      action: copyPathAction(target, language),
    });
  };
}

export function ProjectSourceError({
  message,
  retryLabel,
  onRetry,
  path,
  language,
  compact = false,
}: Readonly<{
  message: string;
  retryLabel: string;
  onRetry?: () => void;
  compact?: boolean;
  path?: string;
  language: string;
}>) {
  return (
    <div
      data-project-source-error=""
      className={
        compact
          ? "flex shrink-0 items-start gap-3 rounded-control bg-control px-3 py-2 text-body-small text-muted-foreground"
          : "flex min-h-0 flex-col items-center justify-center gap-3 overflow-auto px-4 py-3 text-center text-body-small text-muted-foreground"
      }
    >
      <p role="alert" className={compact ? "min-w-0 flex-1" : "max-w-md"}>
        {message}
      </p>
      {path ? (
        <code className="max-w-full overflow-auto whitespace-pre-wrap break-all select-text">
          {formatDisplayPath(path)}
        </code>
      ) : null}
      {path || onRetry ? (
        <div className="flex shrink-0 flex-wrap justify-center gap-2">
          {path ? <CopyFilePathButton path={path} language={language} /> : null}
          {onRetry ? (
            <Button
              type="button"
              size={compact ? "toolbar" : "sm"}
              variant="outline"
              onClick={onRetry}
            >
              {retryLabel}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
