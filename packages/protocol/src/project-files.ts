import { Type, type Static } from "@sinclair/typebox";

import {
  ProjectRootInputsSchema,
  ProjectRootIdSchema,
  ProjectRootPathSchema,
  type ProjectRootInputs,
} from "./project-root.js";
import { ProjectSchema } from "./project-entity.js";
export {
  DateTimeSchema,
  NullableDateTimeSchema,
  ProjectSchema,
  type Project,
} from "./project-entity.js";

export const ProjectRelativePathSchema = Type.String({
  minLength: 1,
  pattern: "^(?![A-Za-z]:)(?!/)(?!.*(?:^|/)\\.\\.?(?:/|$))(?!.*//)(?!.*\\\\)(?!.*\\/$).+$",
});

export type ProjectRelativePath = Static<typeof ProjectRelativePathSchema>;

export const ProjectFileSearchSessionIdSchema = Type.String({
  maxLength: 128,
  minLength: 1,
  pattern: "^[A-Za-z0-9._:-]+$",
});

export const ProjectFileSearchQuerySchema = Type.Object(
  {
    query: Type.String({ maxLength: 256 }),
    cursor: Type.Optional(ProjectRelativePathSchema),
    rootPath: Type.Optional(ProjectRootPathSchema),
    sessionId: ProjectFileSearchSessionIdSchema,
  },
  { additionalProperties: false },
);

export type ProjectFileSearchQuery = Readonly<Static<typeof ProjectFileSearchQuerySchema>>;

export const ProjectFileSearchEntrySchema = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    path: ProjectRelativePathSchema,
    rootId: ProjectRootIdSchema,
    rootPath: ProjectRootPathSchema,
  },
  { additionalProperties: false },
);

export type ProjectFileSearchEntry = Readonly<Static<typeof ProjectFileSearchEntrySchema>>;

export const ProjectFileSearchPageSchema = Type.Object(
  {
    data: Type.Array(ProjectFileSearchEntrySchema, { maxItems: 50 }),
    nextCursor: Type.Optional(ProjectRelativePathSchema),
  },
  { additionalProperties: false },
);

export type ProjectFileSearchPage = Readonly<Static<typeof ProjectFileSearchPageSchema>>;

export const StopProjectFileSearchRequestSchema = Type.Object(
  {
    rootPath: Type.Optional(ProjectRootPathSchema),
    sessionId: ProjectFileSearchSessionIdSchema,
  },
  { additionalProperties: false },
);

export type StopProjectFileSearchRequest = Readonly<
  Static<typeof StopProjectFileSearchRequestSchema>
>;

export const StopProjectFileSearchResponseSchema = Type.Object({}, { additionalProperties: false });
export type StopProjectFileSearchResponse = Readonly<
  Static<typeof StopProjectFileSearchResponseSchema>
>;

export const ProjectFileReferencePathSchema = Type.String({
  maxLength: 32_768,
  minLength: 1,
  pattern: "^[^\\u0000\\r\\n]+$",
});

export type ProjectFileReferencePath = Static<typeof ProjectFileReferencePathSchema>;

export const ProjectDirectoryPathSchema = ProjectRootPathSchema;

export type ProjectDirectoryPath = Static<typeof ProjectDirectoryPathSchema>;

export const ProjectDirectoryQuerySchema = Type.Object(
  {
    includeHidden: Type.Optional(Type.Boolean()),
    path: Type.Optional(ProjectDirectoryPathSchema),
  },
  { additionalProperties: false },
);

export type ProjectDirectoryQuery = Readonly<Static<typeof ProjectDirectoryQuerySchema>>;

export const ProjectDirectoryEntrySchema = Type.Object(
  {
    modifiedAtMs: Type.Optional(Type.Integer()),
    name: Type.String({ minLength: 1 }),
    path: ProjectDirectoryPathSchema,
  },
  { additionalProperties: false },
);

export type ProjectDirectoryEntry = Readonly<Static<typeof ProjectDirectoryEntrySchema>>;

export const FilesystemRootSchema = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    path: ProjectDirectoryPathSchema,
  },
  { additionalProperties: false },
);

export type FilesystemRoot = Readonly<Static<typeof FilesystemRootSchema>>;

export const ProjectDirectoryListingSchema = Type.Object(
  {
    entries: Type.Array(ProjectDirectoryEntrySchema),
    parentPath: Type.Union([ProjectDirectoryPathSchema, Type.Null()]),
    path: ProjectDirectoryPathSchema,
    roots: Type.Array(FilesystemRootSchema),
  },
  { additionalProperties: false },
);

export type ProjectDirectoryListing = Readonly<Static<typeof ProjectDirectoryListingSchema>>;

export const HostFileKindSchema = Type.Union([
  Type.Literal("file"),
  Type.Literal("image"),
  Type.Literal("directory"),
]);

export type HostFileKind = Static<typeof HostFileKindSchema>;

export const HostFileQuerySchema = Type.Object(
  {
    includeHidden: Type.Optional(Type.Boolean()),
    kind: HostFileKindSchema,
    path: Type.Optional(ProjectDirectoryPathSchema),
  },
  { additionalProperties: false },
);

export type HostFileQuery = Readonly<Static<typeof HostFileQuerySchema>>;

export const HostFileEntrySchema = Type.Object(
  {
    modifiedAtMs: Type.Optional(Type.Integer()),
    name: Type.String({ minLength: 1 }),
    path: ProjectDirectoryPathSchema,
    type: Type.Union([Type.Literal("directory"), Type.Literal("file")]),
  },
  { additionalProperties: false },
);

export type HostFileEntry = Readonly<Static<typeof HostFileEntrySchema>>;

export const HostFileListingSchema = Type.Object(
  {
    entries: Type.Array(HostFileEntrySchema),
    parentPath: Type.Union([ProjectDirectoryPathSchema, Type.Null()]),
    path: ProjectDirectoryPathSchema,
    roots: Type.Array(FilesystemRootSchema),
  },
  { additionalProperties: false },
);

export type HostFileListing = Readonly<Static<typeof HostFileListingSchema>>;

export const ImportHostAttachmentRequestSchema = Type.Object(
  { path: ProjectDirectoryPathSchema },
  { additionalProperties: false },
);

export type ImportHostAttachmentRequest = Readonly<
  Static<typeof ImportHostAttachmentRequestSchema>
>;

const expectedProject = {
  expectedRootId: Type.Optional(ProjectRootIdSchema),
  expectedName: Type.Optional(ProjectSchema.properties.name),
};
export const AddProjectRequestSchema = Type.Object(
  { roots: ProjectRootInputsSchema, ...expectedProject },
  { additionalProperties: false },
);

type AddProjectRequestValue = Static<typeof AddProjectRequestSchema>;
export type AddProjectRequest = Readonly<
  Omit<AddProjectRequestValue, "roots"> & { roots: ProjectRootInputs }
>;

const ProjectMutationPageSchema = Type.Object(
  { data: Type.Array(ProjectSchema), nextCursor: Type.Null() },
  { additionalProperties: false },
);

export const AddProjectResponseSchema = Type.Object(
  { project: ProjectSchema, projects: ProjectMutationPageSchema },
  { additionalProperties: false },
);

export type AddProjectResponse = Readonly<Static<typeof AddProjectResponseSchema>>;

export const ProjectOpenAppIdSchema = Type.Union([
  Type.Literal("visual-studio-code"),
  Type.Literal("system-default"),
  Type.Literal("zed"),
  Type.Literal("windsurf"),
  Type.Literal("finder"),
  Type.Literal("terminal"),
  Type.Literal("ghostty"),
  Type.Literal("iterm2"),
  Type.Literal("xcode"),
  Type.Literal("android-studio"),
  Type.Literal("file-manager"),
  Type.Literal("gnome-terminal"),
  Type.Literal("konsole"),
  Type.Literal("xfce-terminal"),
  Type.Literal("explorer"),
  Type.Literal("windows-terminal"),
  Type.Literal("command-prompt"),
]);

export type ProjectOpenAppId = Static<typeof ProjectOpenAppIdSchema>;

export const ProjectOpenAppKindSchema = Type.Union([
  Type.Literal("editor"),
  Type.Literal("file-manager"),
  Type.Literal("system-default"),
  Type.Literal("terminal"),
  Type.Literal("tool"),
]);

export type ProjectOpenAppKind = Static<typeof ProjectOpenAppKindSchema>;

export const ProjectOpenAppSchema = Type.Object(
  {
    id: ProjectOpenAppIdSchema,
    kind: ProjectOpenAppKindSchema,
    name: Type.String({ minLength: 1 }),
    // 只传宿主缩略图，应用路径留在宿主。旧客户端和图标缺失时可省略。
    iconDataUrl: Type.Optional(
      Type.String({
        maxLength: 32_768,
        pattern: "^data:image/(png|svg\\+xml);base64,[A-Za-z0-9+/]+={0,2}$",
      }),
    ),
  },
  { additionalProperties: false },
);

export type ProjectOpenApp = Readonly<Static<typeof ProjectOpenAppSchema>>;

export const ProjectOpenPlatformSchema = Type.Union([
  Type.Literal("darwin"),
  Type.Literal("linux"),
  Type.Literal("win32"),
]);

export type ProjectOpenPlatform = Static<typeof ProjectOpenPlatformSchema>;

export const ProjectOpenCapabilitiesResponseSchema = Type.Object(
  {
    apps: Type.Array(ProjectOpenAppSchema, { uniqueItems: true }),
    platform: ProjectOpenPlatformSchema,
  },
  { additionalProperties: false },
);

export type ProjectOpenCapabilitiesResponse = Readonly<
  Static<typeof ProjectOpenCapabilitiesResponseSchema>
>;

export const OpenProjectRequestSchema = Type.Object(
  {
    taskId: Type.Optional(Type.String({ minLength: 1 })),
    appId: ProjectOpenAppIdSchema,
    path: Type.Optional(ProjectFileReferencePathSchema),
  },
  { additionalProperties: false },
);

export type OpenProjectRequest = Readonly<Static<typeof OpenProjectRequestSchema>>;

export const OpenProjectResponseSchema = Type.Object(
  {
    appId: ProjectOpenAppIdSchema,
    path: Type.Optional(ProjectFileReferencePathSchema),
  },
  { additionalProperties: false },
);

export type OpenProjectResponse = Readonly<Static<typeof OpenProjectResponseSchema>>;

export const ReorderProjectsRequestSchema = Type.Object(
  {
    projectIds: Type.Array(Type.String({ minLength: 1 }), {
      minItems: 1,
      uniqueItems: true,
    }),
  },
  { additionalProperties: false },
);

export type ReorderProjectsRequest = Readonly<Static<typeof ReorderProjectsRequestSchema>>;

export const RenameProjectRequestSchema = Type.Object(
  { ...expectedProject, name: Type.String({ maxLength: 200, minLength: 1, pattern: "\\S" }) },
  { additionalProperties: false },
);

export type RenameProjectRequest = Readonly<Static<typeof RenameProjectRequestSchema>>;

export const RenameProjectResponseSchema = Type.Object(
  { project: ProjectSchema, projects: ProjectMutationPageSchema },
  { additionalProperties: false },
);

export type RenameProjectResponse = Readonly<Static<typeof RenameProjectResponseSchema>>;

// 移除仅删除 Codexly 注册信息，请求体不接受任何磁盘删除选项。
export const RemoveProjectRequestSchema = Type.Object(
  { permanent: Type.Optional(Type.Boolean()), ...expectedProject },
  { additionalProperties: false },
);

export type RemoveProjectRequest = Readonly<Static<typeof RemoveProjectRequestSchema>>;

export const RemoveProjectResponseSchema = Type.Object(
  {
    projectId: Type.String({ minLength: 1 }),
    projects: ProjectMutationPageSchema,
    status: Type.Literal("removed"),
  },
  { additionalProperties: false },
);

export type RemoveProjectResponse = Readonly<Static<typeof RemoveProjectResponseSchema>>;
