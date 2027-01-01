import type { useTaskRename } from "@codexly/workbench/use-task-rename";
import type { Project } from "@/protocol/index.js";
import type { ComponentProps } from "react";

import { ProjectDirectoryPickerDialog } from "@codexly/workbench/views/project-directory-picker-dialog";
import { ProjectCreateDialog } from "../../projects/components/project-create-dialog.js";
import { ProjectRemoveDialog } from "./project-remove-dialog.js";
import { ProjectRenameDialog } from "./project-rename-dialog.js";
import { TaskRenameDialog } from "@codexly/workbench/views/task-rename-dialog";

type ProjectSidebarDialogsProps = Readonly<{
  client: ComponentProps<typeof ProjectCreateDialog>["client"];
  isProjectActionPending: boolean;
  isProjectAddPending: boolean;
  projectPickerMode: "existing" | "create" | Project | undefined;
  onAddProject: (rootPaths: readonly string[]) => Promise<boolean>;
  onCloseProjectDialog: (projectId: string) => void;
  onCloseProjectPicker: () => void;
  onRemoveProject: (project: Project, permanent: boolean) => void;
  onRenameProject: (project: Project, name: string) => void;
  removingProject: Project | null;
  renamingProject: Project | null;
  taskRenameDialog: ReturnType<typeof useTaskRename>["dialog"];
}>;

export function ProjectSidebarDialogs({
  client,
  isProjectActionPending,
  isProjectAddPending,
  projectPickerMode,
  onAddProject,
  onCloseProjectDialog,
  onCloseProjectPicker,
  onRemoveProject,
  onRenameProject,
  removingProject,
  renamingProject,
  taskRenameDialog,
}: ProjectSidebarDialogsProps) {
  return (
    <>
      {taskRenameDialog && <TaskRenameDialog key={taskRenameDialog.taskId} {...taskRenameDialog} />}
      {projectPickerMode === "create" ? (
        <ProjectCreateDialog client={client} onAdd={onAddProject} onClose={onCloseProjectPicker} />
      ) : projectPickerMode ? (
        <ProjectDirectoryPickerDialog
          mode={typeof projectPickerMode === "object" ? "relink" : "project"}
          {...(typeof projectPickerMode === "object" ? { hostLabel: projectPickerMode.name } : {})}
          client={client}
          isAdding={isProjectAddPending}
          onAdd={onAddProject}
          onClose={onCloseProjectPicker}
        />
      ) : null}

      {renamingProject === null ? null : (
        <ProjectRenameDialog
          initialName={renamingProject.name}
          isPending={isProjectActionPending}
          key={renamingProject.id}
          onClose={() => {
            onCloseProjectDialog(renamingProject.id);
          }}
          onRename={(name) => {
            onRenameProject(renamingProject, name);
          }}
        />
      )}

      {removingProject === null ? null : (
        <ProjectRemoveDialog
          isPending={isProjectActionPending}
          key={removingProject.id}
          onClose={() => {
            onCloseProjectDialog(removingProject.id);
          }}
          onRemove={(permanent) => {
            onRemoveProject(removingProject, permanent);
          }}
          project={removingProject}
        />
      )}
    </>
  );
}
