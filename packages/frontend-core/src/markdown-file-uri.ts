const FILE_URI_PREFIX = "/__codexly_file_uri__/";
const LINE_FRAGMENT = /^#L(\d+)(?:-L?\d+)?$/iu;
const PATH_WITH_LINE = /^([^?#]+\.[a-z\d]+)(#L\d+(?:-L?\d+)?)$/iu;
const SCHEME = /^[a-z][a-z\d+.-]*:/iu;
const DRIVE_PATH = /^[a-z]:\//iu;
const INLINE_FILE =
  /^((?:[a-z]:)?[\p{L}\p{N}._/\\@-]+\.(?:[cm]?[jt]sx?|vue|svelte|html?|css|scss|less|jsonc?|ya?ml|toml|mdx?|txt|xml|svg|py|rs|go|java|kt|c|cpp|h|hpp|sh|sql|lock|png|jpe?g|webp|gif|pdf))(?::([1-9]\d*)(?::\d+)?|#L([1-9]\d*)(?:-L?\d+)?)?$/iu;

interface MarkdownNode {
  type?: string;
  url?: string;
  value?: string;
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
  const match = /^(?:(search)\/)?(\d+)?\/(.+)$/u.exec(href.slice(FILE_URI_PREFIX.length));
  if (!match?.[3]) return null;
  try {
    const path = referencePath(decodeURIComponent(match[3]));
    return path === null
      ? null
      : { path, lineNumber: match[2] ?? null, ...(match[1] ? { lookup: true as const } : {}) };
  } catch {
    return null;
  }
}

function toFileReference(href: string): string | null {
  let value: string;
  let fragment: string;
  if (/^(?:file:\/\/(?:localhost)?|sandbox:)\/(?!\/)/iu.test(href)) {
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

/** 在 URL 清洗前保留宿主文件路径和行号，路径授权仍由宿主决定。 */
export function markdownFileUriRemarkPlugin(inlineFiles = false) {
  return (tree: MarkdownNode, file: { value: unknown }) => {
    const source = String(file.value);
    if (
      !/file:\/\/|sandbox:\/|#L\d|(?:\.|%2e){2}\//iu.test(source) &&
      !(inlineFiles && source.includes("\x60"))
    )
      return;
    const visit = (node: MarkdownNode) => {
      const href = node.url;
      if (
        href &&
        (node.type === "link" || node.type === "image") &&
        /^\/__(?:codexly|codeagent)_relative__\//u.test(href)
      ) {
        // 浏览器会把占位目录后的 ../ 折叠成站点根路径。只转义分隔符，使两端原有的单次解码还原相对路径。
        node.url = href.replace(/((?:\.|%2e){2})\//giu, "$1%2F");
        return;
      }
      if (node.type === "link" && href) {
        try {
          node.url = toFileReference(href) ?? href;
        } catch {
          // 无效 URL 沿用原有的 URL 清洗逻辑。
        }
        return;
      }
      if (node.type === "linkReference" || !node.children) return;
      for (const [index, child] of node.children.entries()) {
        // 只认完整的行内文件名，已成链接的代码片段、代码块和普通标识符保留 Markdown 语义。
        const match =
          inlineFiles && child.type === "inlineCode" && child.value
            ? INLINE_FILE.exec(child.value)
            : null;
        const value = match?.[1];
        const candidate =
          value && /^[a-z]:[\\/]/iu.test(value) ? value.replaceAll("\\", "/") : value;
        if (!candidate || !match || referencePath(candidate) === null) {
          visit(child);
          continue;
        }
        const relative = !candidate.startsWith("/") && !DRIVE_PATH.test(candidate);
        const lookup = relative && !/^\.\.?\//u.test(candidate) ? "search/" : "";
        node.children[index] = {
          type: "link",
          url:
            FILE_URI_PREFIX +
            lookup +
            (match[2] ?? match[3] ?? "") +
            "/" +
            encodeURIComponent(candidate),
          children: [child],
        };
      }
    };
    visit(tree);
  };
}

export function assistantMarkdownFileRemarkPlugin() {
  return markdownFileUriRemarkPlugin(true);
}

// Agent 输出使用“绝对路径:行号”表达文件定位；渲染时拆出行号，避免把路径暴露给用户。
const LOCAL_FILE_REFERENCE_PATTERN =
  /^(?<path>(?:\/|[a-z]:[\\/]|\\\\).+?\.[a-z0-9]+?)(?::(?<line>\d+)(?::\d+)?)?$/i;
type FileReferenceMetadata = Readonly<{
  lineNumber: string | null;
  path: string;
  prompt: boolean;
  lookup?: true;
}>;

function decodeMarkdownFileReference(href: string): string {
  try {
    // Markdown href 遵循 URL 编码规则；预览前只解码一次，避免 Client 再次编码百分号。
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}
export function getFileReferenceMetadata(
  href: string | undefined,
  promptPrefix: string,
  relativePrefix: string,
  uncPrefix: string,
): FileReferenceMetadata | null {
  if (href === undefined) {
    return null;
  }
  const fileUriReference = getMarkdownFileUriReference(href);
  if (fileUriReference !== null) return { ...fileUriReference, prompt: false };
  const decodedHref = decodeMarkdownFileReference(href);
  if (decodedHref.startsWith(promptPrefix)) {
    return {
      lineNumber: null,
      path: decodedHref.slice(promptPrefix.length),
      prompt: true,
    };
  }
  const match = LOCAL_FILE_REFERENCE_PATTERN.exec(decodedHref);
  const matchedGroups = match?.groups;
  if (matchedGroups === undefined) {
    return null;
  }

  const matchedPath = matchedGroups["path"];
  const filePath = matchedPath?.startsWith(uncPrefix)
    ? `//${matchedPath.slice(uncPrefix.length)}`
    : matchedPath?.startsWith(relativePrefix)
      ? matchedPath.slice(relativePrefix.length)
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
