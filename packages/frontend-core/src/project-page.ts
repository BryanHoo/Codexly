import type { Page } from "@codexly/protocol";
export function upsertProjectInPage<Project extends { id: string }>(
  currentPage: Page<Project> | undefined,
  project: Project,
): Page<Project> {
  if (currentPage === undefined) {
    return { data: [project], nextCursor: null };
  }
  const projectIndex = currentPage.data.findIndex((candidate) => candidate.id === project.id);
  if (projectIndex < 0) {
    return { ...currentPage, data: [project, ...currentPage.data] };
  }
  return {
    ...currentPage,
    data: currentPage.data.map((candidate, index) =>
      index === projectIndex ? project : candidate,
    ),
  };
}

export function reorderProjectPage<Project extends { id: string }>(
  currentPage: Page<Project> | undefined,
  projectIds: readonly string[],
): Page<Project> | undefined {
  if (currentPage === undefined) {
    return undefined;
  }
  if (
    currentPage.data.length !== projectIds.length ||
    new Set(projectIds).size !== projectIds.length
  ) {
    return undefined;
  }
  const projectById = new Map(currentPage.data.map((project) => [project.id, project]));
  const reorderedProjects = projectIds.flatMap((projectId) => {
    const project = projectById.get(projectId);
    return project === undefined ? [] : [project];
  });
  if (reorderedProjects.length !== currentPage.data.length) {
    return undefined;
  }
  return { ...currentPage, data: reorderedProjects };
}
