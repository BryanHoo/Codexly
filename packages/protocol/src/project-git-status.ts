import { Type, type Static } from "@sinclair/typebox";
import { ProjectRootPathSchema } from "./project-root.js";

export const GitSnapshotSchema = Type.String({
  maxLength: 64,
  minLength: 64,
  pattern: "^[a-f0-9]{64}$",
});
export const GitBranchNameSchema = Type.String({ maxLength: 1_024, minLength: 1, pattern: "\\S" });
export const GitChildRepositorySchema = Type.String({
  maxLength: 1_024,
  minLength: 1,
  pattern: "^(?!\\.{1,2}$)(?!.*[\\u0000\\r\\n])[^/\\\\]+$",
});
// Git 路径来自 NUL 协议：允许目录尾斜杠及原生特殊字符，遍历边界由 Rust 再次校验。
export const GitPathSchema = Type.String({
  minLength: 1,
  pattern:
    "^(?!/)(?![A-Za-z]:)(?![\\s\\S]*\\u0000)(?![\\s\\S]*//)(?![\\s\\S]*(?:^|/)\\.\\.?(?:/|$))[\\s\\S]+$",
});

const GitStatusCursorSchema = Type.String({ maxLength: 85, pattern: "^[a-f0-9]{64}:[0-9]+$" });
const FileChangeStatsSchema = Type.Object(
  {
    additions: Type.Integer({ minimum: 0 }),
    removals: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

const ProjectGitFileChangeSchema = Type.Object(
  {
    diff: Type.String(),
    stats: Type.Optional(FileChangeStatsSchema),
    truncated: Type.Optional(Type.Boolean()),
    kind: Type.Union([Type.Literal("create"), Type.Literal("update"), Type.Literal("delete")]),
    path: GitPathSchema,
  },
  { additionalProperties: false },
);

export const ProjectGitStatusSchema = Type.Object(
  {
    nextCursor: Type.Optional(Type.Union([GitStatusCursorSchema, Type.Null()])),
    stats: Type.Optional(FileChangeStatsSchema),
    totalChanges: Type.Optional(Type.Integer({ minimum: 0 })),
    baseBranches: Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true }),
    branch: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    branches: Type.Array(GitBranchNameSchema, { uniqueItems: true }),
    repositoryMode: Type.Union([
      Type.Literal("root"),
      Type.Literal("children"),
      Type.Literal("none"),
    ]),
    snapshot: GitSnapshotSchema,
    staged: Type.Array(ProjectGitFileChangeSchema),
    unstaged: Type.Array(ProjectGitFileChangeSchema),
  },
  { additionalProperties: false },
);

export type ProjectGitStatus = Readonly<Static<typeof ProjectGitStatusSchema>>;

export const ProjectGitStatusQuerySchema = Type.Object(
  {
    cursor: Type.Optional(Type.Union([GitStatusCursorSchema, Type.Literal("0")])),
    diffPath: Type.Optional(GitPathSchema),
    diffStaged: Type.Optional(Type.Boolean()),
    includeDiff: Type.Optional(Type.Boolean()),
    paged: Type.Optional(Type.Boolean()),
    repository: Type.Optional(GitChildRepositorySchema),
    rootPath: ProjectRootPathSchema,
  },
  { additionalProperties: false },
);

export type ProjectGitStatusQuery = Readonly<Static<typeof ProjectGitStatusQuerySchema>>;
