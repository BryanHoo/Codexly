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
