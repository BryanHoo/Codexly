import { parseCodeComment, getCodeCommentRemainder, type CodeCommentDirective } from "@codexly/frontend-core/code-comment-directive";
import { IncrementalMessageResponseProcessor as SharedMessageProcessor } from "@codexly/frontend-core/incremental-message-response";

export type CodeComment = CodeCommentDirective;

export type ParsedCodeComments = Readonly<{
  comments: CodeComment[];
  markdown: string;
}>;

export const parseCodeCommentDirective = parseCodeComment;

export function parseCodeComments(markdown: string): ParsedCodeComments {
  const response = new SharedMessageProcessor({ parseComment: parseCodeComment, commentRemainder: getCodeCommentRemainder, normalizeReferences: (source) => source }).process(markdown);
  return { comments: response.comments, markdown: response.markdown };
}
