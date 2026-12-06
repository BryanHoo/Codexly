import { TooltipLabel } from "@codexly/ui/core/tooltip";
import { projectDocumentLinkRemarkPlugin } from "@codexly/frontend-core/project-document-link";
import {
  assistantMarkdownFileRemarkPlugin,
  getMarkdownFileUriReference,
  markdownFileUriRemarkPlugin,
} from "@codexly/frontend-core/markdown-file-uri";
import {
  ProjectDocumentLinksContext,
  useProjectDocumentLink,
} from "@codexly/ui/core/project-document-links";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import { assistantDirectiveRemarkPlugin } from "@codexly/frontend-core/assistant-directive-remark";
import { renderAssistantDirectiveLink } from "@codexly/ui/core/message-assistant-directive";
import { getFileCitationPath } from "@codexly/frontend-core/codex-file-citation";
import { MessageFileCitation } from "@codexly/ui/core/message-file-citation";
import { InlineCitation } from "@codexly/ui/agent/inline-citation";
import {
  MessageImageProvider,
  type ResolveMessageImage,
} from "@codexly/ui/core/message-markdown-image";
import { deferredMermaid as mermaid } from "./deferred-mermaid.js";
import { writeClipboardText } from "@codexly/frontend-core/clipboard";
import type { TextSnapshot } from "@codexly/frontend-core/append-only-text";
import {
  InteractiveMessageBlock,
  StreamingMarkdown,
  useStreamingMarkdownTree,
} from "@codexly/ui/agent/streaming-markdown";
import { Copy, Download, ExternalLink, File, FolderOpen } from "lucide-react";
import {
  createContext,
  memo,
  useContext,
  useMemo,
  type ComponentProps,
  type ReactElement,
} from "react";
import { defaultRemarkPlugins, type Streamdown, type Components } from "streamdown";
import { Button } from "../core/button.js";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../core/context-menu.js";
import { useTranslation } from "../../../i18n/i18n.js";
import { MessageMarkdownImageAttachment } from "../../../features/workbench/components/message-image-attachment.js";
import { CodeComments } from "./code-comments.js";
import { useMessageFileDownload } from "./message-file-download.js";
import {
  useMessageRole,
  type MessageFileReference,
  type MessageFileReferenceOpenMode,
} from "./message.js";
import {
  IncrementalMessageResponseProcessor,
  RELATIVE_FILE_REFERENCE_PREFIX,
  UNC_FILE_REFERENCE_PREFIX,
} from "./message-response-processing.js";
import { promptReferenceTokenClassName } from "./prompt-reference-token.js";
type MarkdownLinkProps = ComponentProps<"a"> & {
  node?: unknown;
};
type FileReferenceMetadata = Readonly<{
  lineNumber: string | null;
  path: string;
  prompt: boolean;
  lookup?: true;
}>;
interface MarkdownNode {
  children?: MarkdownNode[];
  lang?: string;
  type?: string;
  url?: string;
  value?: string;
}
const MessageFileReferenceContext = createContext<
  ((reference: MessageFileReference, mode?: MessageFileReferenceOpenMode) => void) | null
>(null);
const STREAMING_ANIMATION = {
  animation: "fadeIn",
  duration: 180,
  easing: "ease-out",
  sep: "word",
  stagger: 12,
} as const;
function FileReferenceContextMenu({
  children,
  onOpen,
  reference,
}: Readonly<{
  children: ReactElement;
  onOpen: (reference: MessageFileReference, mode?: MessageFileReferenceOpenMode) => void;
  reference: MessageFileReference;
}>) {
  const { t } = useTranslation("workbench");
  const download = useMessageFileDownload(reference);
  // 缩写需要打开时才能确定宿主路径，避免复制或下载未经解析的目标。
  if (reference.lookup) return children;
  return (
    <ContextMenu modal={false}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent
        aria-label={t("openMenu.targetLabel", { path: formatDisplayPath(reference.path) })}
      >
        <ContextMenuItem
          onSelect={() => {
            // 菜单关闭不等待剪贴板授权，失败时保留当前引用状态。
            void writeClipboardText(reference.path).catch(() => undefined);
          }}
        >
          <Copy aria-hidden="true" className="size-4 text-muted-foreground" />
          <span>{t("openMenu.copyAbsolutePath")}</span>
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() => {
            onOpen(reference, "containing-folder");
          }}
        >
          <FolderOpen aria-hidden="true" className="size-4 text-muted-foreground" />
          <span>{t("openMenu.openContainingFolder")}</span>
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() => {
            onOpen(reference, "popup");
          }}
        >
          <ExternalLink aria-hidden="true" className="size-4 text-muted-foreground" />
          <span>{t("openMenu.openInNewWindow")}</span>
        </ContextMenuItem>
        {download === null ? null : (
          <ContextMenuItem asChild>
            <a download={download.name} href={download.url}>
              <Download aria-hidden="true" className="size-4 text-muted-foreground" />
              <span>{t("openMenu.download")}</span>
            </a>
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
// Agent 输出使用“绝对路径:行号”表达文件定位；渲染时拆出行号，避免把路径暴露给用户。
const LOCAL_FILE_REFERENCE_PATTERN =
  /^(?<path>(?:\/|[a-z]:[\\/]|\\\\).+?\.[a-z0-9]+?)(?::(?<line>\d+)(?::\d+)?)?$/i;
const PROMPT_FILE_REFERENCE_PREFIX = "/__codexly_prompt_reference__/";
const PROMPT_FILE_REFERENCE_PATTERN =
  /(^|\s)@(?<path>[^\s,!?;:，。！？；：、()[\]{}"'`]+)(?=$|\s|[,!?;:，。！？；：、()[\]{}"'`])/gu;
const MESSAGE_RESPONSE_CONTROLS = {
  code: { copy: true, download: false },
  mermaid: true,
  table: false,
} as const;
const MESSAGE_RESPONSE_PLUGINS = { mermaid } as const;
function decodeMarkdownFileReference(href: string): string {
  try {
    // Markdown href 遵循 URL 编码规则；预览前只解码一次，避免 Client 再次编码百分号。
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}
function getFileReferenceMetadata(href: string | undefined): FileReferenceMetadata | null {
  if (href === undefined) {
    return null;
  }
  const fileUriReference = getMarkdownFileUriReference(href);
  if (fileUriReference !== null) return { ...fileUriReference, prompt: false };
  const decodedHref = decodeMarkdownFileReference(href);
  if (decodedHref.startsWith(PROMPT_FILE_REFERENCE_PREFIX)) {
    return {
      lineNumber: null,
      path: decodedHref.slice(PROMPT_FILE_REFERENCE_PREFIX.length),
      prompt: true,
    };
  }
  const match = LOCAL_FILE_REFERENCE_PATTERN.exec(decodedHref);
  const matchedGroups = match?.groups;
  if (matchedGroups === undefined) {
    return null;
  }

  const matchedPath = matchedGroups["path"];
  const filePath = matchedPath?.startsWith(UNC_FILE_REFERENCE_PREFIX)
    ? `//${matchedPath.slice(UNC_FILE_REFERENCE_PREFIX.length)}`
    : matchedPath?.startsWith(RELATIVE_FILE_REFERENCE_PREFIX)
      ? matchedPath.slice(RELATIVE_FILE_REFERENCE_PREFIX.length)
      : matchedPath?.match(/^\/[a-z]:[\\/]/i)
        ? matchedPath.slice(1)
        : matchedPath;
  if (filePath === undefined) {
    return null;
  }

  return {
    lineNumber: matchedGroups["line"] ?? null,
    path: filePath,
    prompt: false,
  };
}
function splitPromptFileReferenceText(value: string): MarkdownNode[] {
  const nodes: MarkdownNode[] = [];
  let cursor = 0;
  for (const match of value.matchAll(PROMPT_FILE_REFERENCE_PATTERN)) {
    const path = match.groups?.["path"];
    if (path === undefined) {
      continue;
    }
    const referenceStart = match.index + (match[1]?.length ?? 0);
    if (referenceStart > cursor) {
      nodes.push({ type: "text", value: value.slice(cursor, referenceStart) });
    }
    nodes.push({
      children: [{ type: "text", value: formatDisplayPath(path.split("/").at(-1) ?? path) }],
      type: "link",
      url: `${PROMPT_FILE_REFERENCE_PREFIX}${encodeURIComponent(path)}`,
    });
    cursor = referenceStart + path.length + 1;
  }
  if (cursor < value.length) {
    nodes.push({ type: "text", value: value.slice(cursor) });
  }
  return nodes;
}
function promptFileReferenceRemarkPlugin() {
  return (tree: MarkdownNode) => {
    // 只改写 Markdown 普通文本，已有链接和行内/块级代码由 AST 边界自然隔离。
    const transform = (node: MarkdownNode) => {
      if (node.type === "link" || node.type === "linkReference" || node.children === undefined) {
        return;
      }
      node.children = node.children.flatMap((child) => {
        if (child.type === "text" && child.value !== undefined) {
          return splitPromptFileReferenceText(child.value);
        }
        transform(child);
        return child;
      });
    };
    transform(tree);
  };
}
function rawMarkupRemarkPlugin() {
  return (tree: MarkdownNode) => {
    const transform = (node: MarkdownNode, parentType?: string) => {
      if (node.type === "html") {
        // Agent 输出不执行原始标记；将 XML/HTML 源码转成可复制且安全转义的代码节点。
        node.type = parentType === "paragraph" ? "inlineCode" : "code";
        if (node.type === "code") {
          node.lang = "xml";
        }
        return;
      }

      for (const child of node.children ?? []) {
        transform(child, node.type);
      }
    };

    transform(tree);
  };
}
function MarkdownLink({ children, className = "", href, node, ...props }: MarkdownLinkProps) {
  // Streamdown 注入的语法树节点不能透传给原生元素。
  void node;
  const onOpenFileReference = useContext(MessageFileReferenceContext);
  const documentLink = useProjectDocumentLink(href, children, {
    ...props,
    className: `font-medium text-brand underline underline-offset-2 ${className}`,
  });
  const { t } = useTranslation("workbench");
  if (documentLink !== null) return documentLink;
  const directiveLink = renderAssistantDirectiveLink(href, children, (key) =>
    t(`assistantDirectives.${key}`, { ns: "common" }),
  );
  if (directiveLink !== null) return directiveLink;
  const citationPath = getFileCitationPath(href);
  if (citationPath !== null) {
    const reference = { lineNumber: null, path: citationPath };
    const card = (
      <MessageFileCitation
        path={citationPath}
        openLabel={t("openMenu.systemDefault")}
        onOpen={onOpenFileReference}
      />
    );
    return onOpenFileReference === null ? (
      card
    ) : (
      <FileReferenceContextMenu onOpen={onOpenFileReference} reference={reference}>
        {card}
      </FileReferenceContextMenu>
    );
  }

  const fileReference = getFileReferenceMetadata(href);
  if (fileReference !== null) {
    const displayPath = formatDisplayPath(fileReference.path);
    if (fileReference.prompt) {
      const classNames = `${promptReferenceTokenClassName} relative top-0.5 select-none ${className}`;
      const content = (
        <>
          <File aria-hidden="true" className="size-4 shrink-0" />
          <span className="truncate">{children}</span>
        </>
      );
      if (onOpenFileReference !== null) {
        const reference = { lineNumber: null, path: fileReference.path };
        return (
          <FileReferenceContextMenu onOpen={onOpenFileReference} reference={reference}>
            <TooltipLabel tip={displayPath}>
              <Button
                variant="embedded"
                aria-label={`@${displayPath}`}
                className={`${classNames} cursor-pointer hover:bg-control-hover`}
                data-prompt-file-reference={fileReference.path}
                onClick={() => {
                  onOpenFileReference(reference);
                }}
                size="embedded"
                type="button"
              >
                {content}
              </Button>
            </TooltipLabel>
          </FileReferenceContextMenu>
        );
      }
      return (
        <TooltipLabel tip={displayPath}>
          <span
            className={classNames}
            aria-description={displayPath}
            data-prompt-file-reference={fileReference.path}
          >
            {content}
          </span>
        </TooltipLabel>
      );
    }
    const content = (
      <>
        <span>{typeof children === "string" ? formatDisplayPath(children) : children}</span>
        {fileReference.lineNumber === null ? null : (
          <span className="markdown-file-reference__line">{`(line ${fileReference.lineNumber})`}</span>
        )}
      </>
    );
    if (onOpenFileReference !== null) {
      const reference = {
        lineNumber: fileReference.lineNumber === null ? null : Number(fileReference.lineNumber),
        path: fileReference.path,
        ...(fileReference.lookup ? { lookup: true as const } : {}),
      };
      return (
        <FileReferenceContextMenu onOpen={onOpenFileReference} reference={reference}>
          <TooltipLabel tip={displayPath}>
            <Button
              variant="ghost"
              className={`markdown-file-reference cursor-pointer text-brand underline decoration-transparent underline-offset-2 transition-colors hover:text-brand-strong hover:decoration-current ${className}`}
              aria-description={displayPath}
              data-file-reference="true"
              onClick={() => {
                onOpenFileReference(reference);
              }}
              type="button"
            >
              {content}
            </Button>
          </TooltipLabel>
        </FileReferenceContextMenu>
      );
    }
    return (
      <TooltipLabel tip={displayPath}>
        <span
          className={`markdown-file-reference text-brand ${className}`}
          aria-description={displayPath}
          data-file-reference="true"
        >
          {content}
        </span>
      </TooltipLabel>
    );
  }
  return (
    <InlineCitation
      newTabLabel={t("openMenu.openInNewWindow")}
      className={`font-medium text-brand underline decoration-current/35 underline-offset-2 transition-colors hover:text-brand-strong ${className}`}
      href={href}
      {...props}
    >
      {children}
    </InlineCitation>
  );
}

export type MessageResponseProps = ComponentProps<typeof Streamdown> & {
  resolveImage?: ResolveMessageImage;
  textSource?: TextSnapshot;
  onOpenFileReference?: (
    reference: MessageFileReference,
    mode?: MessageFileReferenceOpenMode,
  ) => void;
  promptFileReferences?: boolean;
};
function MessageResponseContent({
  children,
  className = "",
  components,
  onOpenFileReference,
  parseMarkdownIntoBlocksFn,
  promptFileReferences = false,
  remarkPlugins,
  resolveImage,
  textSource,
  ...props
}: MessageResponseProps) {
  const documentLinks = useContext(ProjectDocumentLinksContext);
  const role = useMessageRole();
  const fileRemarkPlugin = documentLinks
    ? projectDocumentLinkRemarkPlugin
    : role === "assistant" && onOpenFileReference
      ? assistantMarkdownFileRemarkPlugin
      : markdownFileUriRemarkPlugin;
  const responseProcessor = useMemo(() => new IncrementalMessageResponseProcessor(), []);
  const parsedResponse = responseProcessor.process(textSource ?? children ?? "");
  const streaming = props.mode !== "static" && props.isAnimating !== false;
  // 时间线结束时会切到 static；快照正文仍复用分块树，避免退回全文解析和另一套正文结构。
  const enabled = textSource !== undefined && parseMarkdownIntoBlocksFn === undefined;
  const blockTree = useStreamingMarkdownTree(parsedResponse, streaming, enabled);
  const markdownComponents: Components = useMemo(
    () => ({
      ...components,
      a: MarkdownLink,
      img: components?.img ?? MessageMarkdownImageAttachment,
    }),
    [components],
  );
  const resolvedRemarkPlugins = useMemo(
    () => [
      // Streamdown 收到自定义插件后不再注入默认 GFM；必须显式保留表格等标准扩展。
      ...Object.values(defaultRemarkPlugins),
      assistantDirectiveRemarkPlugin,
      fileRemarkPlugin,
      rawMarkupRemarkPlugin,
      ...(promptFileReferences ? [promptFileReferenceRemarkPlugin] : []),
      ...(remarkPlugins ?? []),
    ],
    [fileRemarkPlugin, promptFileReferences, remarkPlugins],
  );

  return (
    <MessageImageProvider resolveImage={resolveImage}>
      <MessageFileReferenceContext.Provider value={onOpenFileReference ?? null}>
        <StreamingMarkdown
          {...(!enabled && props.isAnimating ? { animated: STREAMING_ANIMATION } : {})}
          enabled={enabled}
          tree={blockTree}
          fast={
            components === undefined &&
            remarkPlugins === undefined &&
            props.rehypePlugins === undefined &&
            props.plugins === undefined &&
            !promptFileReferences
          }
          className={`size-full markdown-typography ${className}`}
          controls={MESSAGE_RESPONSE_CONTROLS}
          {...props}
          BlockComponent={InteractiveMessageBlock}
          components={markdownComponents}
          {...(parseMarkdownIntoBlocksFn === undefined ? {} : { parseMarkdownIntoBlocksFn })}
          plugins={MESSAGE_RESPONSE_PLUGINS}
          remarkPlugins={resolvedRemarkPlugins}
        >
          {parsedResponse.markdown}
        </StreamingMarkdown>
        <CodeComments comments={parsedResponse.comments} />
      </MessageFileReferenceContext.Provider>
    </MessageImageProvider>
  );
}

export const MessageResponse = memo(
  MessageResponseContent,
  (previousProps, nextProps) =>
    previousProps.textSource === nextProps.textSource &&
    previousProps.children === nextProps.children &&
    previousProps.isAnimating === nextProps.isAnimating &&
    previousProps.mode === nextProps.mode &&
    previousProps.onOpenFileReference === nextProps.onOpenFileReference &&
    previousProps.resolveImage === nextProps.resolveImage &&
    previousProps.promptFileReferences === nextProps.promptFileReferences,
);

MessageResponse.displayName = "MessageResponse";

export default MessageResponse;
