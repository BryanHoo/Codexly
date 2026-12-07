export const common = {
  assistantDirectives: {
    "followup": "Add to composer",
    "git-stage": "Staging receipt",
    "git-commit": "Commit receipt",
    "git-create-branch": "Branch receipt",
    "git-push": "Push receipt",
    "git-create-pr": "PR receipt",
    "git-create-pr-draft": "Draft PR receipt",
  },

  imagePreview: {
    actualSize: "Original size",
    fit: "Fit to container",
    loadError: "Unable to preview image",
    loading: "Loading image",
    zoomIn: "Zoom in",
    zoomOut: "Zoom out",
  },
  actions: {
    close: "Close notification",
    backToWorkbench: "Back to workbench",
    retry: "Retry",
  },
  app: {
    actionFailed: "Action failed",
    actionSucceeded: "Action completed",
    loadingProjects: "Loading projects",
    noProjects: "No projects added",
    notificationRegion: "Notifications",
  },
  errors: {
    taskDeletionBlockedByForks:
      "This task can’t be deleted because forked tasks still use its history. You can archive it, or delete the related forked tasks first and try again.",
    attachmentTooLarge: "The attachment is too large. Files support up to 50 MiB and images up to 512 MiB.",
    gitPathEncodingUnsupported: "Rename non-UTF-8 Git filenames and retry.",
    gitRepositoryUnavailable: "Git repository unavailable. Reselect its root.",
    gitCommandFailed: "Git failed. Check repository status and retry. See diagnostic logs.",
    gitInvalidBranch: "The branch name is invalid. Change it and try again.",
    gitLocalChangesOverwritten: "Switching would overwrite local changes. Commit or stash them, then retry.",
    gitNotFound: "Git was not found. Install Git and restart CodeAgent.",
    gitSnapshotChanged: "Files changed. Refresh Git status and retry.",
    gitStatusTooLarge: "Git data exceeds the limit. Reduce the scope or ignore generated files.",
    fileOpenTargetUnavailable: "The file does not exist or cannot be accessed. Check whether it was moved or deleted, and check access permissions.",
    fileOpenApplicationFailed: "The system default application could not open the file. Check its default application in Finder or your file manager.",
    notFoundDescription: "This address does not match a registered application route.",
    notFoundTitle: "Page not found",
    routeErrorLabel: "Route error",
    routeErrorTitle: "Failed to load page",
    workbenchLoad: {
      startup: {
        title: "Couldn't load the workbench",
        description: "Try again. If the problem persists, restart CodeAgent.",
      },
      tasks: {
        title: "Couldn't load project tasks",
        description: "Try again to reload the task list for this project.",
      },
      skills: {
        title: "Couldn't load skills",
        description: "Try again to reload the list of available skills.",
      },
      settings: {
        title: "Couldn't load workbench settings",
        description: "Try again to reload the workbench settings.",
      },
    },
  },
  language: {
    english: "English",
    simplifiedChinese: "Simplified Chinese",
  },
} as const;
