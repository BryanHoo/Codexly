const FILE_URI_PREFIX = "/__codexly_file_uri__/";

interface MarkdownNode {
  type?: string;
  url?: string;
  children?: MarkdownNode[];
}

function localPath(path: string): string | null {
  if (!path.startsWith("/") || /^\/[\\/]/u.test(path) || /[\p{Cc}]/u.test(path)) return null;
  return path.replace(/^\/([a-z]:\/)/iu, "$1");
}

export function getMarkdownFileUriReference(href: string) {
  if (!href.startsWith(FILE_URI_PREFIX)) return null;
  const match = /^(\d+)?\/(.+)$/u.exec(href.slice(FILE_URI_PREFIX.length));
  if (!match?.[2]) return null;
  try {
    const value = decodeURIComponent(match[2]);
    const path = localPath(/^[a-z]:\//iu.test(value) ? "/" + value : value);
    return path === null ? null : { path, lineNumber: match[1] ?? null };
  } catch {
    return null;
  }
}

/** 在 Markdown URL 清洗前，只将本机文件链接转换为应用内文件引用。 */
export function markdownFileUriRemarkPlugin() {
  return (tree: MarkdownNode, file: { value: unknown }) => {
    if (!/file:\/\//iu.test(String(file.value))) return;
    const visit = (node: MarkdownNode) => {
      const href = node.url;
      if (node.type === "link" && href && /^file:\/\/(?:localhost)?\/(?!\/)/iu.test(href)) {
        try {
          const url = new URL(href);
          const value = decodeURIComponent(url.pathname);
          // URL 在 Windows 盘符前保留斜杠。引用交给现有工作区打开流程校验和定位。
          if (!url.hostname && localPath(value) !== null) {
            const line = /^#L(\d+)(?:-L?\d+)?$/iu.exec(url.hash)?.[1] ?? "";
            node.url = FILE_URI_PREFIX + line + "/" + encodeURIComponent(value);
          }
        } catch {
          // 无效 URL 沿用原有的 URL 清洗逻辑。
        }
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}
