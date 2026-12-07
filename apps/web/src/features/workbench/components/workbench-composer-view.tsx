import { TurnGenerationStatus } from "@codexly/ui/agent/turn-generation-status";
import { buildTaskAttachmentUrl } from "@codexly/client";
import {
  ComposerInteractionBoundary,
  ComposerWriteAccessNotice,
} from "@codexly/ui/core/composer-interaction-boundary";
import { formatDisplayPath } from "@codexly/frontend-core/display-path";
import {
  ComposerSubmitActions,
  composerSubmitButtonClassName,
} from "@codexly/ui/core/composer-submit-actions";
import { SplitComposer } from "@codexly/ui/core/split-composer";
import {
  AGENT_FILE_ACCEPT,
  AGENT_IMAGE_ACCEPT,
  MAX_AGENT_FILE_BYTES,
  MAX_AGENT_FILE_TOTAL_BYTES,
  MAX_AGENT_IMAGES,
  MAX_AGENT_IMAGE_BYTES,
  MAX_AGENT_IMAGE_TOTAL_BYTES,
} from "@codexly/protocol";
import { ArrowDown, ArrowUp, Folder, LoaderCircle, Pencil, SendHorizontal, X } from "lucide-react";

import { useTranslation } from "../../../i18n/i18n.js";
import {
  PromptInput,
  PromptInputActionAddAttachments,
  PromptInputBody,
  PromptInputSubmit,
  isPromptInputComposing,
  isPromptInputNewlineShortcut,
} from "../../../shared/components/agent/prompt-input.js";
import { Button } from "../../../shared/components/core/button.js";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../shared/components/core/tooltip.js";
import {
  LARGE_PASTE_CHARACTER_THRESHOLD,
  PASTED_TEXT_ATTACHMENT_NAME,
  resolveComposerPlaceholder,
} from "../composer-state.js";
import { movePromptCommandSelection } from "./prompt-command.js";
import { WorkbenchComposerFooter } from "./workbench-composer-footer.js";
import { ComposerCaptureSubmitIcon } from "./composer-capture-submit-icon.js";
import { shouldNavigatePromptHistory } from "./prompt-history.js";
import { serializePromptSkillContent } from "./prompt-skill-content.js";
import { PromptSkillEditor } from "./prompt-skill-editor.js";
import { ProjectRootSelector } from "./project-root-selector.js";
import { ComposerCommandMenu } from "./workbench-composer-command-menu.js";
import { ComposerFileMenu } from "@codexly/ui/core/workbench-composer-file-menu";
import { ComposerAttachments, ComposerConfigurationToolbar } from "./workbench-composer-toolbar.js";
import {
  resolveQueuedPromptSummary,
  type WorkbenchComposerViewProps,
} from "./workbench-composer-view-contracts.js";
export function ComposerProjectPathButton({
  disabled,
  onOpen,
  projectPath,
}: Readonly<{ disabled: boolean; onOpen: () => void; projectPath: string }>) {
  const { t } = useTranslation("workbench");
  const label = t("composer.openProjectFolder");
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          aria-label={label}
          className="h-6 w-fit min-w-0 max-w-full shrink gap-1 rounded-control px-1 text-caption text-muted-foreground hover:bg-control-hover hover:text-foreground"
          contentAlign="start"
          disabled={disabled}
          onClick={onOpen}
          type="button"
          variant="ghost"
        >
          <Folder aria-hidden="true" className="size-3 shrink-0" />
          <span className="truncate">{formatDisplayPath(projectPath)}</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export function ComposerProjectRootControls({
  onOpen,
  onRootChange,
  projectPath,
  projectPathOpenAvailable = true,
  projectPathOpenDisabled,
  roots,
  selectedRootId,
}: Readonly<{
  onOpen: () => void;
  onRootChange: (rootId: string) => void;
  projectPath: string;
  projectPathOpenAvailable?: boolean;
  projectPathOpenDisabled: boolean;
  roots: WorkbenchComposerViewProps["projectRoots"];
  selectedRootId: string;
}>) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1" data-composer-project-root-controls="">
      <ProjectRootSelector onChange={onRootChange} roots={roots} value={selectedRootId} />
      {projectPathOpenAvailable ? (
        <div className="min-w-0 flex-1">
          <ComposerProjectPathButton
            disabled={projectPathOpenDisabled}
            onOpen={onOpen}
            projectPath={projectPath}
          />
        </div>
      ) : null}
    </div>
  );
}
export function WorkbenchComposerView(props: WorkbenchComposerViewProps) {
  const { t, i18n } = useTranslation(["workbench", "settings"]);
  const generationRuntime = props.generationRuntime;
  // 生成状态先占位，让异步问答和引导队列仍紧邻输入框。
  const generationStatus =
    generationRuntime?.store !== undefined && generationRuntime.activeTurnId !== undefined ? (
      <TurnGenerationStatus
        store={generationRuntime.store}
        turnId={generationRuntime.activeTurnId}
        engine={generationRuntime.metadata?.engine}
        generatingLabel={t("composer.generating")}
        toolCallsLabel={(count) => t("composer.generationToolCalls", { count })}
      />
    ) : null;
  const editingIndex = props.queuedPrompts.findIndex((prompt) => prompt.status === "editing");
  const queueActionsDisabled = props.isSubmitting || props.writeAccess === "checking";
  const sendLabel = i18n.language.startsWith("zh") ? "发送" : "Send";
  const writeAccessMessage = t(
    props.writeAccess === "unavailable" ? "composer.writeAccessUnavailable" : "composer.threadBusy",
  );
  const submitButton = (
    <PromptInputSubmit
      aria-label={
        props.captureMode
          ? t("actions.save")
          : props.submitAction === "queue"
            ? t("composer.queueMessage")
            : props.submitAction === "steer"
              ? t("composer.sendSteer")
              : props.submitAction === "interrupt"
                ? t("composer.stop")
                : t("composer.submit")
      }
      disabled={
        props.turnControlsDisabled ||
        props.submitAction === "blocked" ||
        (props.submitAction === "start" &&
          ((!props.captureMode && !props.canSubmit) ||
            (props.acp
              ? props.acp.isBusy
              : props.selectedModel === undefined ||
                props.selectedReasoningEffort === undefined))) ||
        (props.submitAction === "interrupt" &&
          (!props.canInterrupt || props.activeTurnId === undefined))
      }
      className={
        props.captureMode || props.submitAction === "interrupt"
          ? "size-8 shrink-0"
          : composerSubmitButtonClassName
      }
      onClick={props.submitAction === "interrupt" ? props.onInterrupt : undefined}
      status={props.state === "running" && props.hasComposerInput ? "idle" : props.state}
      type={props.submitAction === "interrupt" ? "button" : "submit"}
    >
      {props.captureMode ? (
        <ComposerCaptureSubmitIcon />
      ) : props.submitAction === "interrupt" ? undefined : (
        sendLabel
      )}
    </PromptInputSubmit>
  );
  return (
    <ComposerInteractionBoundary access={props.writeAccess} message={writeAccessMessage}>
      <SplitComposer
        collapsible={props.footerVisible}
        label={t("composer.landmark")}
        expandLabel={t("split.expandComposer")}
        collapseLabel={t("split.collapseComposer")}
        stopLabel={t("composer.stop")}
        onInterrupt={props.onInterrupt}
        interruptible={
          props.canInterrupt && !props.turnControlsDisabled && props.activeTurnId !== undefined
        }
        notice={
          <>
            {generationStatus}
            {props.asyncQuestions}
          </>
        }
        footer={(controls, collapsed) => (
          <WorkbenchComposerFooter
            props={props}
            controls={controls}
            collapsed={collapsed}
            rootControls={
              <ComposerProjectRootControls
                onOpen={props.onOpenProjectPath}
                onRootChange={props.onProjectRootChange}
                projectPath={props.projectPath}
                projectPathOpenDisabled={props.projectPathOpenDisabled}
                roots={props.projectRoots}
                selectedRootId={props.selectedProjectRootId}
              />
            }
          />
        )}
      >
        <div className="relative mx-auto w-full max-w-content" ref={props.commandSurfaceRef}>
          <ComposerCommandMenu props={props} />
          <ComposerFileMenu props={props} t={t} />
          {props.queuedPrompts.length === 0 ? null : (
            <div aria-label={t("composer.queuedMessages")} className="mb-2 space-y-1.5" role="list">
              {props.queuedPrompts.map((queuedPrompt, index) => {
                const blockedByEdit = editingIndex >= 0 && index >= editingIndex;
                const summary = resolveQueuedPromptSummary(
                  queuedPrompt,
                  t("composer.attachmentCount", { count: queuedPrompt.files.length }),
                );
                return (
                  <div
                    className="flex min-w-0 items-center gap-2 rounded-control border border-separator bg-control px-2 py-1.5"
                    key={queuedPrompt.id}
                    role="listitem"
                  >
                    <span className="min-w-0 flex-1 truncate text-label text-foreground">
                      {summary}
                    </span>
                    {queuedPrompt.status === "awaiting-response" ? (
                      <span
                        aria-label={t("composer.waitingToSend")}
                        className="inline-flex shrink-0 items-center gap-1 text-caption text-muted-foreground"
                        role="status"
                      >
                        <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                        {t("composer.waitingToSend")}
                      </span>
                    ) : queuedPrompt.status === "editing" ? (
                      <span
                        aria-label={t("composer.editingQueued")}
                        className="inline-flex shrink-0 items-center gap-1 text-caption text-brand"
                        role="status"
                      >
                        <Pencil aria-hidden="true" className="size-3.5" />
                        {t("composer.editingQueued")}
                      </span>
                    ) : (
                      <>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              aria-label={t("composer.moveQueuedUp", { summary })}
                              disabled={queueActionsDisabled || blockedByEdit || index === 0}
                              onClick={() => {
                                props.moveQueuedPrompt(queuedPrompt.id, -1);
                              }}
                              size="icon-sm"
                              type="button"
                              variant="ghost"
                            >
                              <ArrowUp aria-hidden="true" className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>{t("composer.moveQueuedUpTooltip")}</TooltipContent>
                        </Tooltip>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              aria-label={t("composer.moveQueuedDown", { summary })}
                              disabled={
                                queueActionsDisabled ||
                                index === props.queuedPrompts.length - 1 ||
                                blockedByEdit
                              }
                              onClick={() => {
                                props.moveQueuedPrompt(queuedPrompt.id, 1);
                              }}
                              size="icon-sm"
                              type="button"
                              variant="ghost"
                            >
                              <ArrowDown aria-hidden="true" className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>{t("composer.moveQueuedDownTooltip")}</TooltipContent>
                        </Tooltip>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              aria-label={t("composer.editQueued", { summary })}
                              disabled={queueActionsDisabled || editingIndex >= 0}
                              onClick={() => {
                                props.editQueuedPrompt(queuedPrompt);
                              }}
                              size="icon-sm"
                              type="button"
                              variant="ghost"
                            >
                              <Pencil aria-hidden="true" className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>{t("composer.editQueuedTooltip")}</TooltipContent>
                        </Tooltip>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              aria-label={t("composer.steerNow", { summary })}
                              className="hover:text-brand"
                              disabled={
                                queueActionsDisabled ||
                                blockedByEdit ||
                                props.taskId === undefined ||
                                (props.activeTurnId === undefined
                                  ? !props.canSubmit
                                  : !props.canSteer)
                              }
                              onClick={() => {
                                props.steerQueuedPrompt(queuedPrompt);
                              }}
                              size="icon-sm"
                              type="button"
                              variant="ghost"
                            >
                              <SendHorizontal aria-hidden="true" className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>{t("composer.steerNowTooltip")}</TooltipContent>
                        </Tooltip>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              aria-label={t("composer.cancelQueued", { summary })}
                              className="hover:text-danger"
                              disabled={queueActionsDisabled}
                              onClick={() => {
                                props.removeQueuedPrompt(queuedPrompt.id);
                              }}
                              size="icon-sm"
                              type="button"
                              variant="ghost"
                            >
                              <X aria-hidden="true" className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>{t("composer.cancelQueuedTooltip")}</TooltipContent>
                        </Tooltip>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          <PromptInput
            attachments={props.attachments}
            aria-busy={props.state === "submitting" || props.state === "reconnecting"}
            className="relative w-full"
            copiedAttachmentUrl={(projectId, taskId, id) =>
              buildTaskAttachmentUrl("", projectId, taskId, id)
            }
            data-state={props.state}
            disabled={props.attachmentsDisabled}
            fileAccept={AGENT_FILE_ACCEPT}
            globalDrop
            imageAccept={AGENT_IMAGE_ACCEPT}
            largePasteCharacterThreshold={LARGE_PASTE_CHARACTER_THRESHOLD}
            maxFileSize={MAX_AGENT_FILE_BYTES}
            maxFileTotalSize={MAX_AGENT_FILE_TOTAL_BYTES}
            maxImageSize={MAX_AGENT_IMAGE_BYTES}
            maxImages={MAX_AGENT_IMAGES}
            maxImageTotalSize={MAX_AGENT_IMAGE_TOTAL_BYTES}
            multiple
            resetKey={props.composerScope}
            onAttachmentsChange={props.onAttachmentsChange}
            onCopiedAttachmentError={() => {
              props.onViewError(new Error(t("composer.attachmentReadFailed")));
            }}
            onError={(error) => {
              props.onViewError(new Error(error.message));
            }}
            onSubmit={props.onSubmit}
            pastedTextFileName={PASTED_TEXT_ATTACHMENT_NAME}
          >
            <ComposerAttachments projectId={props.projectId} />
            <PromptInputBody>
              <input name="message" type="hidden" value={props.promptSubmissionText} />
              <PromptSkillEditor
                aria-activedescendant={props.activeCommandItemId}
                aria-controls={
                  props.commandMenuOpen || props.fileMenuOpen ? props.commandMenuId : undefined
                }
                aria-expanded={props.commandMenuOpen || props.fileMenuOpen}
                aria-haspopup="listbox"
                aria-label={t("composer.taskInput")}
                content={props.promptContent}
                disabled={props.draftInputDisabled}
                onChange={props.onPromptChange}
                onKeyDown={(event) => {
                  if (isPromptInputComposing(event.nativeEvent)) {
                    return;
                  }
                  if ((props.commandMenuOpen || props.fileMenuOpen) && props.menuItemCount > 0) {
                    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                      event.preventDefault();
                      props.setActiveCommandIndex((currentIndex) =>
                        movePromptCommandSelection(
                          currentIndex,
                          event.key === "ArrowDown" ? 1 : -1,
                          props.menuItemCount,
                        ),
                      );
                      return;
                    }
                    if (event.key === "Enter" && !isPromptInputNewlineShortcut(event)) {
                      event.preventDefault();
                      props.onSelectActiveCommand();
                    }
                    return;
                  }
                  if (
                    (event.key === "ArrowDown" || event.key === "ArrowUp") &&
                    !(event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
                  ) {
                    const direction = event.key === "ArrowUp" ? "previous" : "next";
                    if (
                      event.currentTarget.selectionStart === event.currentTarget.selectionEnd &&
                      shouldNavigatePromptHistory(
                        event.currentTarget.value,
                        event.currentTarget.selectionStart,
                        direction,
                      ) &&
                      props.onPromptHistoryNavigate(direction)
                    ) {
                      event.preventDefault();
                    }
                  }
                }}
                placeholder={resolveComposerPlaceholder(props.taskId)}
                ref={props.skillEditorRef}
                skills={props.skills}
                scope={props.composerScope}
              />
            </PromptInputBody>
            <ComposerConfigurationToolbar
              props={props}
              leading={
                <PromptInputActionAddAttachments
                  acpConfigOptions={props.acp?.configOptions}
                  className="size-8 shrink-0 px-0"
                  disabled={props.attachmentsDisabled}
                  onSelectKind={props.onSelectAttachmentKind}
                  showDeploymentHost={props.showDeploymentHostAttachments}
                />
              }
            >
              <>
                {props.promptOptimization}
                {props.captureSubmitVisible ? (
                  // 停止操作独立展示，复用底层方形图标，不挂载发送菜单及分隔线。
                  props.captureMode || props.submitAction === "interrupt" ? (
                    submitButton
                  ) : (
                    <ComposerSubmitActions
                      project={
                        props.projectToolsEnabled
                          ? { id: props.projectId, name: props.projectName }
                          : undefined
                      }
                      language={i18n.language}
                      content={serializePromptSkillContent(props.promptContent)}
                      hasInput={props.hasComposerInput}
                      disabled={props.draftInputDisabled || props.isSubmitting}
                      todoDisabled={!props.hasComposerInput || props.isSubmitting}
                      todoLabel={t(
                        props.editingTodoId !== undefined
                          ? "composer.saveTodoChanges"
                          : "composer.saveAsTodo",
                      )}
                      onSaveTodo={props.projectToolsEnabled ? props.onProjectTodoSave : undefined}
                    >
                      {submitButton}
                    </ComposerSubmitActions>
                  )
                ) : null}
              </>
            </ComposerConfigurationToolbar>
            <ComposerWriteAccessNotice access={props.writeAccess} message={writeAccessMessage} />
          </PromptInput>
        </div>
      </SplitComposer>
    </ComposerInteractionBoundary>
  );
}
