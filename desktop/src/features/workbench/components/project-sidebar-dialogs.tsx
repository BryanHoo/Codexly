import type { AgentTask, Project } from "@/protocol/index.js";
import type { ComponentProps } from "react";

import { ProjectDirectoryPickerDialog } from "../../projects/components/project-directory-picker-dialog.js";
import { ProjectCreateDialog } from "../../projects/components/project-create-dialog.js";
import { ProjectRemoveDialog } from "./project-remove-dialog.js";
import { ProjectRenameDialog } from "./project-rename-dialog.js";
import { TaskRenameDialog } from "./task-rename-dialog.js";

type ProjectSidebarDialogsProps = Readonly<{
  client: ComponentProps<typeof ProjectCreateDialog>["client"];
  isProjectActionPending: boolean;
  isProjectAddPending: boolean;
  projectPickerMode: "existing" | "create" | Project | undefined;
  onAddProject: (rootPaths: readonly string[]) => Promise<boolean>;
  onCloseProjectDialog: (projectId: string) => void;
  onCloseProjectPicker: () => void;
  onCloseTaskRename: () => void;
  onRemoveProject: (project: Project, permanent: boolean) => void;
  onRenameProject: (project: Project, name: string) => void;
  onRenameTask: (task: AgentTask, title: string) => void;
  removingProject: Project | null;
  renamingProject: Project | null;
  renamingTask: AgentTask | null;
  taskRenamePending: boolean;
}>;

export function ProjectSidebarDialogs({
  client,
  isProjectActionPending,
  isProjectAddPending,
  projectPickerMode,
  onAddProject,
  onCloseProjectDialog,
  onCloseProjectPicker,
  onCloseTaskRename,
  onRemoveProject,
  onRenameProject,
  onRenameTask,
  removingProject,
  renamingProject,
  renamingTask,
  taskRenamePending,
}: ProjectSidebarDialogsProps) {
  return (
    <>
      {renamingTask === null ? null : (
        <TaskRenameDialog
          initialTitle={renamingTask.title}
          isPending={taskRenamePending}
          key={renamingTask.id}
          onClose={onCloseTaskRename}
          onRename={(title) => {
            onRenameTask(renamingTask, title);
          }}
        />
      )}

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
