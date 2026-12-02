const FILE_URI_PREFIX = "/__codexly_file_uri__/";
const LINE_FRAGMENT = /^#L(\d+)(?:-L?\d+)?$/iu;
const PATH_WITH_LINE = /^([^?#]+\.[a-z\d]+)(#L\d+(?:-L?\d+)?)$/iu;
const SCHEME = /^[a-z][a-z\d+.-]*:/iu;
const DRIVE_PATH = /^[a-z]:\//iu;

interface MarkdownNode {
  type?: string;
  url?: string;
  children?: MarkdownNode[];
}

function localPath(path: string): string | null {
  if (!path.startsWith("/") || /^\/[\\/]/u.test(path) || /[\p{Cc}]/u.test(path)) return null;
  return path.replace(/^\/([a-z]:\/)/iu, "$1");
}

function referencePath(value: string): string | null {
  if (value.startsWith("/") || DRIVE_PATH.test(value)) {
    return localPath(value.startsWith("/") ? value : "/" + value);
  }
  // 相对路径由当前任务的工作目录处理，不能成为浏览器导航或系统协议调用。
  return /^[/\\]|[\p{Cc}]/u.test(value) || SCHEME.test(value) ? null : value;
}

export function getMarkdownFileUriReference(href: string) {
  if (!href.startsWith(FILE_URI_PREFIX)) return null;
  const match = /^(\d+)?\/(.+)$/u.exec(href.slice(FILE_URI_PREFIX.length));
  if (!match?.[2]) return null;
  try {
    const path = referencePath(decodeURIComponent(match[2]));
    return path === null ? null : { path, lineNumber: match[1] ?? null };
  } catch {
    return null;
  }
}

function toFileReference(href: string): string | null {
  let value: string;
  let fragment: string;
  if (/^file:\/\/(?:localhost)?\/(?!\/)/iu.test(href)) {
    const url = new URL(href);
    value = decodeURIComponent(url.pathname);
    if (url.hostname || localPath(value) === null) return null;
    fragment = url.hash;
  } else {
    const match = PATH_WITH_LINE.exec(href);
    if (!match?.[1] || !match[2]) return null;
    value = decodeURIComponent(match[1]);
    if (referencePath(value) === null) return null;
    fragment = match[2];
  }
  const line = LINE_FRAGMENT.exec(fragment)?.[1] ?? "";
  return FILE_URI_PREFIX + line + "/" + encodeURIComponent(value);
}

/** 在 URL 清洗前保留本地 file URI 和文件路径的行号片段。 */
export function markdownFileUriRemarkPlugin() {
  return (tree: MarkdownNode, file: { value: unknown }) => {
    if (!/file:\/\/|#L\d/iu.test(String(file.value))) return;
    const visit = (node: MarkdownNode) => {
      const href = node.url;
      if (node.type === "link" && href) {
        try {
          node.url = toFileReference(href) ?? href;
        } catch {
          // 无效 URL 沿用原有的 URL 清洗逻辑。
        }
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}
