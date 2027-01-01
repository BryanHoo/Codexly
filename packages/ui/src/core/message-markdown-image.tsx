import type { ProjectFileSearchPage, ProjectSourceFile } from "@codexly/protocol";
import {
  createContext,
  useContext,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import { getMarkdownImagePath } from "@codexly/frontend-core/markdown-image-source";
import { hostFilePath } from "@codexly/frontend-core/host-path";

// SDK 只在渲染时生成地址，浏览器按可见性加载图片，不预读文件或经过脚本传输字节。
export type ResolveMessageImage = (path: string) => string;
const ImageSourceContext = createContext<ResolveMessageImage | undefined>(undefined);

export function MessageImageProvider({
  children,
  resolveImage,
}: {
  children: ReactNode;
  resolveImage?: ResolveMessageImage | undefined;
}) {
  const inherited = useContext(ImageSourceContext);
  return (
    <ImageSourceContext.Provider value={resolveImage ?? inherited}>
      {children}
    </ImageSourceContext.Provider>
  );
}

type MarkdownImageProps = ComponentProps<"img"> & {
  node?: unknown;
  unavailableLabel: string;
  renderPreview?: (image: ReactElement, url: string, name: string) => ReactNode;
};

export function MessageMarkdownImage({
  src,
  node,
  unavailableLabel,
  alt,
  renderPreview,
  ...props
}: MarkdownImageProps) {
  void node;
  const resolveImage = useContext(ImageSourceContext);
  const path = typeof src === "string" ? getMarkdownImagePath(src) : null;
  const url = path === null ? src : resolveImage?.(path);
  const [failedUrl, setFailedUrl] = useState<ComponentProps<"img">["src"]>();
  if (!url || failedUrl === url) {
    return (
      <span role="img" aria-label={alt ?? unavailableLabel} className="text-muted-foreground">
        {unavailableLabel}
        {alt ? "：" + alt : ""}
      </span>
    );
  }
  const image = (
    <img
      {...props}
      alt={alt ?? ""}
      src={url}
      loading="lazy"
      decoding="async"
      onError={(event) => {
        setFailedUrl(url);
        props.onError?.(event);
      }}
    />
  );
  // 预览弹窗复用同一资源地址，保持原任务授权范围。
  return renderPreview && typeof url === "string" ? renderPreview(image, url, alt ?? "") : image;
}

export type FilePreviewSource = Readonly<{
  projectId: string;
  rootPath: string | undefined;
  taskId?: string;
  search: (root: string, query: string, signal: AbortSignal) => Promise<ProjectFileSearchPage>;
  read: (
    path: string,
    cursor: number | undefined,
    signal: AbortSignal,
  ) => Promise<ProjectSourceFile>;
}>;

export const MessageFilePreviewContext = createContext<FilePreviewSource | null>(null);

// 移动端不启用悬浮预览，复制路径仍需使用当前时间线的宿主工作目录。
export const MessageFileRootContext = createContext<string | undefined>(undefined);

export function useMessageFileAbsolutePath(path: string): string | null {
  return hostFilePath(useContext(MessageFileRootContext), path);
}
