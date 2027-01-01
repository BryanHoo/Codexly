import {
  ProjectSourceFileSchema,
  type ProjectSourceFile,
  ProjectTextFileSchema,
  ProjectTextFileRevisionSchema,
  type ProjectTextFileRevision,
  SaveProjectTextFileResponseSchema,
  type ProjectTextFile,
  type SaveProjectTextFileRequest,
  type SaveProjectTextFileResponse,
} from "@codexly/protocol";

import { buildProjectPdfFileUrl } from "./project-pdf-url.js";
import {
  appendQuery,
  projectPath,
  buildProjectImageFileUrl,
  type MutationOptions,
} from "./http-client-transport.js";
import type { ProjectFileReadOptions } from "./http-client-options.js";
import { ProjectDirectoryHttpClient } from "./http-client-project-directory.js";

export class ProjectTextFileHttpClient extends ProjectDirectoryHttpClient {
  public getProjectImageFileUrl(
    projectId: string,
    rootPath: string | undefined,
    path: string,
    taskId?: string,
  ): string {
    return buildProjectImageFileUrl(this.resourceBaseUrl(), projectId, path, rootPath, taskId);
  }

  public getProjectPdfFileUrl(
    projectId: string,
    rootPath: string | undefined,
    path: string,
    taskId?: string,
  ): string {
    return buildProjectPdfFileUrl(this.resourceBaseUrl(), projectId, path, rootPath, taskId);
  }

  public async readProjectSourceFile(
    projectId: string,
    rootPath: string | undefined,
    path: string,
    cursor?: number,
    options: ProjectFileReadOptions = {},
  ): Promise<ProjectSourceFile> {
    const requestPath = appendQuery(`${projectPath(projectId)}/files/source`, {
      cursor,
      path,
      rootPath,
      taskId: options.taskId,
    });
    return this.read(requestPath, ProjectSourceFileSchema, options);
  }

  public async readProjectTextFileRevision(
    projectId: string,
    rootPath: string | undefined,
    path: string,
    options: ProjectFileReadOptions = {},
  ): Promise<ProjectTextFileRevision> {
    return this.read(
      appendQuery(`${projectPath(projectId)}/files/text/revision`, {
        path,
        rootPath,
        taskId: options.taskId,
      }),
      ProjectTextFileRevisionSchema,
      options,
    );
  }
  public async readProjectTextFile(
    projectId: string,
    rootPath: string | undefined,
    path: string,
    options: ProjectFileReadOptions = {},
  ): Promise<ProjectTextFile> {
    return this.read(
      appendQuery(`${projectPath(projectId)}/files/text`, {
        path,
        rootPath,
        taskId: options.taskId,
      }),
      ProjectTextFileSchema,
      options,
    );
  }

  public async saveProjectTextFile(
    projectId: string,
    rootPath: string | undefined,
    input: SaveProjectTextFileRequest,
    options: MutationOptions & Pick<ProjectFileReadOptions, "taskId"> = {},
  ): Promise<SaveProjectTextFileResponse> {
    return this.mutation(
      appendQuery(`${projectPath(projectId)}/files/text`, { rootPath, taskId: options.taskId }),
      input,
      SaveProjectTextFileResponseSchema,
      options,
    );
  }
}
