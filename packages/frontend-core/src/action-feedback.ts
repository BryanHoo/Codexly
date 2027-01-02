import { MAX_AGENT_FILE_BYTES, MAX_AGENT_IMAGE_BYTES } from "@codexly/protocol";

export const actionResults = {
  paired: ["此设备已配对", "Device paired"],
  signedOut: ["已退出当前会话", "Signed out"],
  projectRelinked: ["项目文件夹已重新关联", "Project folder relinked"],
  projectAdded: ["项目已添加", "Project added"],
  gitRefreshed: ["Git 状态已刷新", "Git status refreshed"],
  branchSwitched: ["已切换分支", "Branch switched"],
  branchCreated: ["新分支已创建", "Branch created"],
  approval: ["审批结果已提交", "Decision submitted"],
  reply: ["回复已提交", "Response submitted"],
  attachment: ["附件已添加到消息", "Attachment added to message"],
  copied: ["消息已复制到剪贴板", "Message copied to clipboard"],
  forked: ["已创建分叉任务", "Forked task created"],
  plugin: ["插件安装选择已提交", "Plugin installation choice submitted"],
  taskPinned: ["任务已置顶", "Task pinned"],
  taskUnpinned: ["已取消任务置顶", "Task unpinned"],
  taskRenamed: ["任务已重命名", "Task renamed"],
  taskArchived: [
    "任务已归档，可在已归档任务中恢复",
    "Task archived. Restore it from Archived tasks.",
  ],
  taskRestored: ["任务已恢复到任务列表", "Task restored to the task list"],
  taskDeleted: ["任务已删除", "Task deleted"],
  archivedDeleted: ["已清空归档任务", "Archived tasks deleted"],
  projectRenamed: ["项目已重命名", "Project renamed"],
  projectRemoved: ["项目已从列表移除", "Project removed from the list"],
  scheduleDeleted: ["定时任务已删除", "Scheduled task deleted"],
  scheduleEnabled: ["定时任务已启用", "Scheduled task enabled"],
  scheduleDisabled: ["定时任务已停用", "Scheduled task disabled"],
  scheduleRun: ["已请求运行定时任务", "Scheduled run requested"],
} as const;

export type ActionResult = keyof typeof actionResults;

/** 只为有明确结果的操作提示成功。排序、后台刷新等已有界面反馈，不额外打扰用户。 */
export function mutationResult(
  key: readonly unknown[] | undefined,
  input: unknown,
): ActionResult | undefined {
  if (!key) return;
  const options = typeof input === "object" && input !== null ? input : {};
  if (key[0] === "tasks") {
    switch (key[1]) {
      case "pin":
        return "pinned" in options && options.pinned ? "taskPinned" : "taskUnpinned";
      case "rename":
        return "taskRenamed";
      case "archive":
        return "taskArchived";
      case "unarchive":
        return "taskRestored";
      case "delete":
        return "taskDeleted";
      case "delete-all-archived":
        return "archivedDeleted";
    }
  }
  if (key[0] === "projects" && key.length === 2) {
    if (key[1] === "rename") return "projectRenamed";
    if (key[1] === "remove") return "projectRemoved";
  }
  if (key[0] === "scheduled-tasks") {
    if (key[1] === "delete") return "scheduleDeleted";
    if (key[1] === "run") return "scheduleRun";
    if (key[1] === "enabled")
      return "enabled" in options && options.enabled ? "scheduleEnabled" : "scheduleDisabled";
  }
}

function guidance(reason: string, zh: boolean): string | undefined {
  switch (reason) {
    case "CODEX_HOME_MISSING":
      return zh
        ? "Codex 启动失败：找不到配置目录（默认是用户主目录下的 .codex）。请检查 CODEX_HOME，或恢复目录后重新登录 Codex。"
        : "Codex could not start. Its settings folder (normally .codex in your home folder) is missing. Check CODEX_HOME or restore the folder and sign in to Codex again.";
    case "CODEX_HOME_INACCESSIBLE":
      return zh
        ? "Codex 无法访问配置目录。请检查 .codex 或 CODEX_HOME 指向的目录及其读写权限。"
        : "Codex cannot access its settings. Check the .codex folder or CODEX_HOME and its read/write permissions.";
    case "CODEX_CONFIG_INVALID":
      return zh
        ? "Codex 的 config.toml 格式有误。请检查最近修改的配置，修正 TOML 语法后重试。"
        : "Codex cannot read config.toml. Check recent edits for TOML syntax errors and try again.";
    case "ACP_COMMAND_NOT_FOUND":
      return zh
        ? "启动智能体时找不到程序或工作目录。请检查项目路径和智能体的启动命令。"
        : "The agent executable or working folder was not found. Check the project path and agent command.";
    case "ACP_COMMAND_DENIED":
      return zh
        ? "系统拒绝启动智能体。请检查程序的执行权限和项目目录的访问权限。"
        : "The system blocked the agent. Check permission to run it and access the project folder.";
    case "ACP_AGENT_START_FAILED":
      return zh
        ? "Codex 启动后未能建立连接。请检查 Codex 的安装和登录状态，再重试。"
        : "Could not connect to Codex at startup. Check its installation and sign-in status, then try again.";
    case "ACP_AUTH_REQUIRED":
      return zh
        ? "请先在智能体设置中登录当前账号，再继续。"
        : "Sign in to the selected agent in Settings to continue.";
    case "ACP_MODEL_UNAVAILABLE":
    case "No Agent models are available":
      return zh
        ? "当前模型不可用。请刷新模型列表，或切换到可用的模型或智能体。"
        : "This model is unavailable. Refresh the model list or choose another model or agent.";
    case "ACP_HOST_PROMPT_NOT_SUBMITTED":
      return zh
        ? "消息未发送。请检查智能体的配置和登录状态后重新发送。"
        : "Message not sent. Check agent settings and sign-in status before sending again.";
    case "SUBMISSION_OUTCOME_UNKNOWN":
      return zh
        ? "暂时无法确认消息是否已发送。请先查看任务记录，避免重复发送。"
        : "Delivery is unconfirmed. Check the task history before sending again to avoid duplicates.";
    case "ACP_HOST_REQUEST_FAILED":
    case "Agent provider request failed":
    case "Codex request failed":
    case "ACP service is unavailable":
    case "ACP Agent is unavailable":
    case "Agent unavailable":
      return zh
        ? "智能体未能完成请求。请检查智能体是否已启用、登录，并确认所选模型可用。"
        : "The agent could not complete the request. Check that it is enabled, signed in and has an available model.";
    case "ACP host is unavailable":
    case "ACP host disconnected":
    case "ACP connection closed":
    case "ACP 连接失败":
      return zh
        ? "与智能体的连接已断开。请重启 Codexly，查看任务进度后再决定是否重试。"
        : "Lost the agent connection. Restart Codexly and check task progress before trying again.";
    case "ACP host request timed out":
    case "TimeoutError":
    case "ACP model preview request timed out":
    case "ACP authentication request timed out":
      return zh
        ? "等待响应超时。请检查网络和服务状态，确认操作结果后再重试。"
        : "The request timed out. Check the connection and service status, then verify the result before retrying.";
    case "Failed to fetch":
    case "Load failed":
    case "NetworkError when attempting to fetch resource.":
    case "fetch failed":
      return zh
        ? "无法连接到 Codexly 服务。请检查网络，并确认运行 Codexly 的设备在线、服务已启动。"
        : "Cannot reach Codexly. Check your network and make sure the host device and service are running.";
    case "PAIRING_FAILED":
      return zh
        ? "访问密码不正确或已失效。请核对主机设置的密钥或启动时显示的密码。"
        : "The access password is incorrect or expired. Check the key in Web access on the host or the password shown at startup.";
    case "PAIRING_RATE_LIMITED":
      return zh
        ? "配对尝试次数过多。请稍后再试，并确认使用的是当前访问密码。"
        : "Too many pairing attempts. Wait before trying again and check the current access password.";
    case "ACCESS_DENIED":
      return zh
        ? "没有访问权限。请确认当前设备已配对且会话仍有效。"
        : "Access denied. Check that this device is paired and the session is still valid.";
    case "ACP_HOST_CAPACITY":
    case "IDEMPOTENCY_CAPACITY_EXCEEDED":
      return zh
        ? "正在处理的请求过多。请等待当前操作完成后再试。"
        : "Too many requests are in progress. Wait for current operations to finish and try again.";
    case "TASK_TITLE_CHANGED":
      return zh
        ? "任务标题已在其他窗口更新。请保留输入，重新打开重命名窗口后核对。"
        : "The task title changed in another window. Copy your draft and reopen the rename dialog to check the latest title.";
    case "IDEMPOTENCY_CONFLICT":
      return zh
        ? "请求与已有操作冲突。请刷新查看最新状态，确认后再操作。"
        : "This request conflicts with a previous operation. Refresh and check the latest state before continuing.";
    case "INTERNAL_ERROR":
    case "Internal server error":
      return zh
        ? "Codexly 服务处理请求时出错。请刷新确认结果；如果问题持续，请导出诊断日志。"
        : "Codexly could not process the request. Refresh to verify the result. If this continues, export diagnostics.";
    case "CodexlyResponseError":
      return zh
        ? "无法识别服务返回的数据。请刷新页面，并确认客户端和服务端版本一致。"
        : "Unexpected server response. Reload and check that the app and server versions match.";
    case "Request is too large":
      return zh
        ? "请求内容过大。请缩短消息或减少附件后再试。"
        : "Request too large. Shorten the message or remove some attachments and try again.";
    case "Request is invalid":
      return zh
        ? "请求内容无效。请检查输入，刷新后再试。"
        : "Invalid request. Check your input and refresh before trying again.";
    case "PROJECT_NOT_FOUND":
    case "Project could not be opened":
    case "Project workspace is invalid":
    case "ACP preview workspace is invalid":
      return zh
        ? "无法打开项目。请确认项目目录仍存在且可以访问，必要时重新添加项目。"
        : "Cannot open the project. Check that its folder exists and is accessible, then add it again if needed.";
    case "PROJECT_FILE_NOT_FOUND":
    case "TEXT_FILE_UNAVAILABLE":
    case "GIT_PATH_UNAVAILABLE":
    case "FILE_OPEN_TARGET_UNAVAILABLE":
      return zh
        ? "找不到文件或无法访问。请刷新文件列表，检查路径和读取权限。"
        : "File missing or inaccessible. Refresh the file list and check the path and read permissions.";
    case "PROJECT_FILE_CONFLICT":
      return zh
        ? "同名文件或文件夹已存在，请换一个名称。"
        : "A file or folder already uses that name. Choose another name.";
    case "PROJECT_FILE_MUTATION_FAILED":
    case "filesystem request failed":
      return zh
        ? "无法修改文件。请检查目录写入权限、可用空间以及文件是否被占用。"
        : "Cannot modify the file. Check write permissions, free space and whether the file is in use.";
    case "TEXT_FILE_CONFLICT":
    case "GLOBAL_INSTRUCTIONS_CHANGED":
      return zh
        ? "内容已在其他位置修改。请先保留你的修改，再重新加载并合并，避免覆盖。"
        : "Changed elsewhere. Keep a copy of your edits, then reload and merge the changes.";
    case "TEXT_FILE_UNSUPPORTED":
      return zh
        ? "无法以文本方式打开此文件。请检查文件大小和编码，或用系统应用打开。"
        : "Cannot open this file as text. Check its size and encoding or open it in another app.";
    case "TASK_NOT_FOUND":
    case "TURN_NOT_FOUND":
      return zh
        ? "找不到这段任务记录。请刷新任务列表，确认记录是否已被删除。"
        : "Task history not found. Refresh the task list and check whether it was deleted.";
    case "PROJECT_PATH_IN_USE":
      return zh
        ? "此文件夹已关联项目，请选择其他文件夹。"
        : "This folder is already linked to a project. Choose a different folder.";
    case "PROJECT_NAME_CHANGED":
      return zh
        ? "项目名称已在其他窗口更新。请保留输入，重新打开项目菜单核对。"
        : "The project was renamed in another window. Keep your edits and reopen the project menu to check its current name.";
    case "PROJECT_ROOT_CHANGED":
      return zh
        ? "项目路径已更新，请刷新后重试。"
        : "The project path changed. Refresh and try again.";
    case "TASK_RUNNING":
    case "stop the running task before removing it":
      return zh
        ? "仍有任务在运行。请先停止任务或等待任务结束，再重试。"
        : "A task is still running. Stop it or wait for it to finish, then try again.";
    case "TASK_SNAPSHOT_BUSY":
    case "CODEX_THREAD_BUSY":
      return zh
        ? "任务正在更新。请等待当前操作完成后再试。"
        : "The task is being updated. Wait for it to finish and try again.";
    case "TURN_NOT_RUNNING":
      return zh
        ? "当前回复已结束，无需再停止或引导。请查看最新消息。"
        : "This response has ended. Check the latest messages before continuing.";
    case "ATTACHMENT_NOT_FOUND":
      return zh
        ? "附件已失效或被移除，请重新添加后发送。"
        : "An attachment expired or was removed. Attach it again before sending.";
    case "PENDING_REQUEST_EXPIRED":
    case "PENDING_REQUEST_NOT_FOUND":
    case "PENDING_REQUEST_ALREADY_RESOLVED":
    case "PENDING_REQUEST_MISMATCH":
    case "ASYNC_QUESTION_RESOLVED":
    case "ASYNC_QUESTION_NOT_FOUND":
      return zh
        ? "这条请求已失效或已处理。请刷新任务，查看是否还有待处理的请求。"
        : "This request expired or was handled. Refresh the task to see what still needs a response.";
    case "PROJECT_TODO_CHANGED":
    case "PROJECT_TODO_NOT_FOUND":
      return zh
        ? "待办事项已变更或被删除。请刷新列表后再编辑。"
        : "This item changed or was deleted. Refresh the list before editing.";
    case "GIT_STATUS_CHANGED":
    case "SNAPSHOT_MISMATCH":
      return zh
        ? "文件已变更，请刷新 Git 状态并重新确认选中的文件。"
        : "Files changed. Refresh Git status and review your selection.";
    case "GIT_REPOSITORY_UNAVAILABLE":
      return zh
        ? "无法访问 Git 仓库，请检查项目目录是否为可用的 Git 仓库。"
        : "Repository unavailable. Check that the project folder is a Git repository.";
    case "GIT_REPOSITORY_READ_ONLY":
      return zh
        ? "Git 仓库为只读。请确认当前账号有写入权限。"
        : "This repository is read-only. Check write permissions for your account.";
    case "GIT_MUTATION_IN_PROGRESS":
      return zh
        ? "仓库正在执行其他 Git 操作，请等待完成后再试。"
        : "Another Git operation is running. Wait for it to finish and try again.";
    case "GIT_BRANCH_ALREADY_ACTIVE":
    case "GIT_WORKTREE_ALREADY_ACTIVE":
      return zh
        ? "已在使用该分支或工作树，请刷新查看最新状态。"
        : "This branch or worktree is already active. Refresh to view its current state.";
    case "GIT_BRANCH_ALREADY_EXISTS":
      return zh
        ? "分支已存在，请切换到已有分支或换一个名称。"
        : "That branch exists. Switch to it or use another name.";
    case "GIT_BRANCH_INVALID":
    case "INVALID_BRANCH":
      return zh
        ? "分支名称无效，请检查空格和特殊字符后重试。"
        : "Invalid branch name. Check for spaces and special characters.";
    case "GIT_BRANCH_NOT_FOUND":
    case "GIT_WORKTREE_NOT_FOUND":
      return zh
        ? "分支或工作树已不存在。请刷新列表后重新选择。"
        : "The branch or worktree is missing. Refresh the list and select another.";
    case "GIT_BRANCH_SWITCH_FAILED":
    case "GIT_LOCAL_CHANGES_OVERWRITTEN":
      return zh
        ? "无法切换分支。请检查本地修改是否会被覆盖，先提交或暂存到 git stash。"
        : "Cannot switch branches. Check for conflicting local changes and commit or stash them first.";
    case "GIT_BRANCH_CREATE_FAILED":
    case "GIT_WORKTREE_CREATE_FAILED":
      return zh
        ? "无法创建分支或工作树，请检查名称、目标路径和仓库写入权限。"
        : "Cannot create the branch or worktree. Check the name, path and write permissions.";
    case "GIT_COMMIT_FAILED":
      return zh
        ? "提交失败。请检查所选文件、Git 用户名和邮箱，以及提交钩子的检查结果。"
        : "Commit failed. Check selected files, Git name and email, and commit hook results.";
    case "GIT_PUSH_FAILED":
      return zh
        ? "推送失败。请检查远程地址、写入权限和远程分支是否有新提交。"
        : "Push failed. Check the remote URL, write access and whether the remote has new commits.";
    case "COMMIT_MESSAGE_GENERATION_FAILED":
      return zh
        ? "未能生成提交说明。请检查模型连接，或手动填写后提交。"
        : "Could not generate a commit message. Check the model connection or write one manually.";
    case "UPDATE_NOT_AVAILABLE":
    case "the selected Codexly update is no longer available":
      return zh
        ? "此版本已不可用，请重新检查更新。"
        : "That version is no longer available. Check for updates again.";
    case "UPDATE_CHECK_FAILED":
    case "failed to check for a Codexly update":
      return zh
        ? "无法检查更新。请检查网络连接，稍后再试。"
        : "Cannot check for updates. Check the network and try later.";
    case "UPDATE_ROLLBACK_FAILED":
      return zh
        ? "更新失败，未能恢复原版本。请勿重复安装，请在服务器终端查看备份位置。"
        : "The update and rollback failed. Do not retry. Check the server logs for the backup location.";
    case "UPDATE_INSTALL_FAILED":
    case "failed to install the Codexly update":
      return zh
        ? "更新未能安装。请检查网络、磁盘空间和安装目录写入权限。"
        : "Update installation failed. Check the network, free space and install folder permissions.";
    case "SCHEDULED_TASK_INVALID":
      return zh
        ? "定时任务配置无效，请检查执行时间和任务内容。"
        : "Invalid schedule. Check the run time and task details.";
    case "SCHEDULED_TASK_NOT_FOUND":
      return zh
        ? "找不到定时任务，请刷新列表确认是否已被删除。"
        : "Scheduled task not found. Refresh to check if it was deleted.";
    case "SCHEDULED_TASK_BUSY":
      return zh
        ? "定时任务正在启动，请等待运行记录更新，不要重复启动。"
        : "This task is starting. Wait for the run history to update before starting again.";
    case "PET_DOWNLOAD_FAILED":
    case "PET_NOT_FOUND":
    case "PET_ASSET_INVALID":
      return zh
        ? "宠物资源不可用。请检查网络，刷新列表后重新下载。"
        : "Pet assets unavailable. Check the network, refresh the list and download again.";
    case "SKILL_DIRECTORY_UNAVAILABLE":
      return zh
        ? "无法打开技能目录，请确认目录存在且当前账号有访问权限。"
        : "Cannot open the skills folder. Check the path and access permissions.";
  }
}

// 文件预览仅复用明确的拒绝原因，其他行内提示和诊断记录仍保留各自的展示方式。
function notificationReason(reason: string, zh: boolean): string | undefined {
  switch (reason) {
    case "Request is invalid":
      return zh
        ? "服务拒绝了这次操作，但没有说明原因。请检查所选内容是否仍然有效。"
        : "The service rejected this action without giving a reason. Check that your selection is still valid.";
    case "PROJECT_PATH_OUTSIDE_WORKSPACE":
      return zh
        ? "当前连接无权访问此位置。模型的「完全访问」不会扩大文件访问权限。请在运行 Codexly 的电脑上打开，或将文件复制到当前项目。"
        : "This path is outside the allowed folders. Full agent access does not change file permissions. Open it on the host computer or copy the file into this project.";
    case "PROJECT_PATH_PROTECTED":
      return zh
        ? "无法直接访问 .git 目录。请使用项目的 Git 面板查看仓库信息。"
        : "Codexly cannot access the .git folder directly. Use the project's Git panel to inspect the repository.";
    case "PROJECT_PATH_SYMLINK":
      return zh
        ? "路径包含无法访问的符号链接。请在项目中选择原文件。"
        : "This path contains a symbolic link. Select the original file in the project instead.";
    case "PROJECT_FILE_PERMISSION_DENIED":
      return zh
        ? "系统拒绝了 Codexly 的访问请求。请在运行 Codexly 的电脑上检查文件和所在目录的权限。"
        : "The operating system denied access. Check file and folder permissions on the computer running Codexly.";
    case "INVALID_PATH":
      return zh
        ? "无法使用此路径。请检查文件名和目录是否正确，或从项目文件列表中重新选择。"
        : "This path cannot be used. Check the file and folder names or select the item from the project file list.";
    case "FILE_OPEN_APPLICATION_UNAVAILABLE":
    case "Project open app is unavailable":
      return zh
        ? "未找到可用的打开程序。请确认所选应用已安装，或换一个应用打开。"
        : "The selected app is not available. Check that it is installed or choose another app.";
    case "FILE_OPEN_APPLICATION_FAILED":
      return zh
        ? "所选应用未能打开此文件或文件夹。请在系统文件管理器中尝试打开，或更换应用。"
        : "The selected app could not open this file or folder. Try opening it in your file manager or choose another app.";
    case "PROJECT_ROOT_INVALID":
    case "Invalid project root":
      return zh
        ? "当前项目目录不可用。请确认目录仍在原位置，并重新选择项目或工作树。"
        : "The project folder is unavailable. Check its location and select the project or worktree again.";
    case "PROJECT_FILE_NOT_FOUND":
      return zh
        ? "找不到文件或文件夹。它可能已被移动或改名，请检查路径后重新选择。"
        : "File or folder not found. It may have been moved or renamed. Check the path and select it again.";
    case "IO_FAILED":
    case "filesystem request failed":
      return zh
        ? "文件系统未能完成操作。请检查磁盘是否可用，以及文件所在目录能否访问。"
        : "The file system could not complete the operation. Check that the drive and folder are accessible.";
    case "ATTACHMENT_TOO_LARGE":
    case "Attachment is too large": {
      const fileMiB = MAX_AGENT_FILE_BYTES / 1024 ** 2;
      const imageMiB = MAX_AGENT_IMAGE_BYTES / 1024 ** 2;
      return zh
        ? `附件超过大小限制：普通文件最多 ${String(fileMiB)} MiB，图片最多 ${String(imageMiB)} MiB。`
        : `The attachment is too large. Files support up to ${String(fileMiB)} MiB and images up to ${String(imageMiB)} MiB.`;
    }
    case "Attachment could not be opened":
      return zh
        ? "系统应用未能打开此附件。请检查该文件类型的默认打开方式。"
        : "The system app could not open the attachment. Check the default app for this file type.";
    case "GIT_NOT_FOUND":
      return zh
        ? "未检测到 Git，请安装 Git 并重启 Codexly。"
        : "Git was not found. Please install Git and restart Codexly.";
    case "NO_UPSTREAM":
      return zh
        ? "当前分支还没有关联远程分支。请先设置上游分支再推送。"
        : "This branch has no upstream. Set its remote tracking branch before pushing.";
    case "GIT_STATUS_TOO_LARGE":
    case "GIT_OUTPUT_TOO_LARGE":
      return zh
        ? "Git 返回的数据过多。请缩小查看范围，或将生成文件加入 .gitignore。"
        : "Git returned too much data. Narrow the selection or ignore generated files in .gitignore.";
    case "GIT_PATH_ENCODING_UNSUPPORTED":
      return zh
        ? "Git 中有文件名无法用 UTF-8 显示。请重命名这些文件后重试。"
        : "Some Git filenames are not valid UTF-8. Rename those files and try again.";
    case "GIT_COMMAND_FAILED":
    case "GIT_OUTPUT_INVALID":
      return zh
        ? "Git 命令未能返回有效结果。请在项目目录运行 git status 查看仓库状态。"
        : "Git did not return a usable result. Run git status in the project folder to check the repository.";
    case "ACP host unavailable":
      return guidance("ACP host is unavailable", zh);
    case "ACP request failed":
    case "Engine is unavailable":
      return guidance("ACP_HOST_REQUEST_FAILED", zh);
  }
}

export function notificationGuidance(error: unknown, language: string): string | undefined {
  return matchGuidance(error, language, notificationReason);
}

/** Web 的错误码和桌面宿主的固定消息共用提示。只格式化展示文字，保留原始错误供重试和诊断。 */
export function errorGuidance(error: unknown, language = "zh-CN"): string | undefined {
  return matchGuidance(error, language, guidance);
}

function matchGuidance(
  error: unknown,
  language: string,
  lookup: typeof guidance,
): string | undefined {
  const zh = !language.startsWith("en");
  if (typeof error === "string") return lookup(error.trim(), zh);
  if (!(error instanceof Error)) return;
  const code = "code" in error && typeof error.code === "string" ? error.code : "";
  // 已知业务错误码优先于通用消息，避免旧服务的兜底消息覆盖具体原因。
  const known = lookup(code, zh);
  if (known || (lookup === notificationReason && guidance(code, zh))) return known;
  return lookup(error.message.trim(), zh) ?? lookup(error.name, zh);
}

export function displayError(error: unknown, language = "zh-CN"): string {
  const known = errorGuidance(error, language);
  if (known) return known;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return (
    message.trim() ||
    (language.startsWith("en")
      ? "Could not confirm the result. Refresh to check the latest state before trying again."
      : "暂时无法确认操作结果。请刷新查看最新状态，再决定是否重试。")
  );
}
