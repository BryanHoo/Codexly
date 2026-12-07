export const common = {
  assistantDirectives: {
    followup: "Add to composer",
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
  access: {
    checking: "Checking access",
    codeLabel: "Access password",
    loadError: "Unable to check access",
    pair: "Pair",
    pairing: "Pairing",
    pairingDescription: "Enter the access password configured or shown when CodeAgent started.",
    pairingError: "Unable to pair. Check the access password and try again",
    pairingTitle: "Connect to a trusted LAN session",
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
    notFoundDescription: "This address does not match a registered application route.",
    notFoundTitle: "Page not found",
    routeErrorLabel: "Route error",
    routeErrorTitle: "Failed to load page",
    workbenchLoad: {
      startup: {
        title: "Couldn't load the workbench",
        description: "Make sure the CodeAgent server is running, then try again.",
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
