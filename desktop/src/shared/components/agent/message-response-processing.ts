import { getCodeCommentRemainder } from "@codexly/frontend-core/code-comment-directive";
import { MarkdownMessageResponseProcessor } from "@codexly/frontend-core/markdown-message-response";
import type { ProcessedMessageResponse as SharedResponse } from "@codexly/frontend-core/incremental-message-response";
import { normalizeMarkdownEmphasisBoundaries } from "@codexly/frontend-core/markdown-emphasis";

import {
  parseCodeCommentDirective,
  parseCodeComments,
  type CodeComment,
  type ParsedCodeComments,
} from "./code-comment-parser.js";

const WINDOWS_MARKDOWN_FILE_REFERENCE_PATTERN =
  /\]\(((?:[a-z]:[\\/]|\\\\)[^)\r\n]+?\.[a-z0-9]+(?::\d+(?::\d+)?)?)(?=\))/gi;
const RELATIVE_MARKDOWN_FILE_REFERENCE_PATTERN =
  /\]\(((?![a-z][a-z0-9+.-]*:|\/|#)[^)\r\n]+?\.[a-z0-9]+(?::\d+(?::\d+)?)?)(?=\))/gi;
const LOCAL_MARKDOWN_FILE_REFERENCE_PATTERN =
  /\]\((\/(?!\/)[^)\r\n]+?\.[a-z0-9]+(?::\d+(?::\d+)?)?)(?=\))/gi;

export const UNC_FILE_REFERENCE_PREFIX = "/__codeagent_unc__/";
export const RELATIVE_FILE_REFERENCE_PREFIX = "/__codeagent_relative__/";

export function normalizeMarkdownFileReferences(markdown: string): string {
  // 路径目标不会跨行；该约束允许流式处理只保留尚未结束的当前行。
  // 消费并还原链接前缀，避免旧 WebKit 在加载模块时因后行断言直接报错。
  return markdown
    .replace(WINDOWS_MARKDOWN_FILE_REFERENCE_PATTERN, (_match, reference: string) => {
      const normalizedReference = reference.replaceAll("\\", "/");
      if (/^[a-z]:/i.test(normalizedReference)) {
        return `](/${normalizedReference}`;
      }
      return `](${UNC_FILE_REFERENCE_PREFIX}${normalizedReference.slice(2)}`;
    })
    .replace(
      RELATIVE_MARKDOWN_FILE_REFERENCE_PATTERN,
      (_match, reference: string) => `](${RELATIVE_FILE_REFERENCE_PREFIX}${reference}`,
    )
    .replace(LOCAL_MARKDOWN_FILE_REFERENCE_PATTERN, (_match, reference: string) =>
      `](${reference.replaceAll(" ", "%20").replaceAll("\t", "%09")}`,
    );
}

export function preprocessMessageResponse(markdown: string): ParsedCodeComments {
  const parsedResponse = parseCodeComments(markdown);
  return {
    comments: parsedResponse.comments,
    markdown: normalizeMarkdownEmphasisBoundaries(normalizeMarkdownFileReferences(parsedResponse.markdown)),
  };
}

export type ProcessedMessageResponse = SharedResponse<CodeComment>;
export class IncrementalMessageResponseProcessor extends MarkdownMessageResponseProcessor<CodeComment> {
  constructor() {
    super({ parseComment: parseCodeCommentDirective, commentRemainder: getCodeCommentRemainder, normalizeReferences: normalizeMarkdownFileReferences });
  }
}
