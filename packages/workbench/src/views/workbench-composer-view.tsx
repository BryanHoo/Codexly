import { TurnGenerationStatus } from "@codexly/ui/agent/turn-generation-status";
import {
  ComposerInteractionBoundary,
  ComposerWriteAccessNotice,
} from "@codexly/ui/core/composer-interaction-boundary";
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
  MAX_AGENT_TEXT_BYTES,
} from "@codexly/protocol";
import { ArrowDown, ArrowUp, LoaderCircle, Pencil, Save, SendHorizontal, X } from "lucide-react";

import { useTranslation } from "react-i18next";
import {
  PromptInput,
  PromptInputActionAddAttachments,
  PromptInputBody,
  PromptInputSubmit,
  isPromptInputComposing,
  isPromptInputNewlineShortcut,
} from "@codexly/ui/agent/prompt-input";
import { Button } from "@codexly/ui/core/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@codexly/ui/core/tooltip";
import {
  LARGE_PASTE_CHARACTER_THRESHOLD,
  PASTED_TEXT_ATTACHMENT_NAME,
  resolveComposerPlaceholder,
} from "../composer-state.js";
import { movePromptCommandSelection } from "../prompt-command.js";
import { WorkbenchComposerFooter } from "./workbench-composer-footer.js";
import { shouldNavigatePromptHistory } from "@codexly/client/runtime/prompt-history";
import { serializePromptSkillContent } from "@codexly/frontend-core/prompt-content";
import { PromptSkillEditor } from "@codexly/ui/core/prompt-skill-editor";
import { ComposerProjectRootControls } from "./composer-project-root-controls.js";
import { ComposerCommandMenu } from "./workbench-composer-command-menu.js";
import { ComposerFileMenu } from "@codexly/ui/core/workbench-composer-file-menu";
import { ComposerAttachments, ComposerConfigurationToolbar } from "./workbench-composer-toolbar.js";
import {
  resolveQueuedPromptSummary,
  type WorkbenchComposerViewProps,
} from "../workbench-composer-view-contracts.js";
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
  const queueActionsDisabled = props.isSubmitting || props.writeAccess === "external";
  const sendLabel = i18n.language.startsWith("zh") ? "发送" : "Send";
  const writeAccessMessage = t("composer.threadBusy");
  const submitButton = (
    <PromptInputSubmit
      aria-label={
        props.captureMode
          ? (props.captureSubmitLabel ?? t("actions.save"))
          : props.submitAction === "queue"
            ? t("composer.queueMessage")
            : props.submitAction === "steer"
              ? t("composer.sendSteer")
              : props.submitAction === "interrupt"
                ? t("composer.stop")
                : t("composer.submit")
      }
      disabled={
        props.acpStop?.stopping === true ||
        (!props.acpStop?.pending && props.turnControlsDisabled) ||
        props.submitAction === "blocked" ||
        (props.submitAction !== "interrupt" &&
          (!props.hasComposerInput ||
            (props.submitAction !== "steer" && !props.captureMode && !props.canSubmit) ||
            (props.acp
              ? props.acp.isBusy
              : props.selectedModel === undefined ||
                props.selectedReasoningEffort === undefined))) ||
        (props.submitAction === "interrupt" &&
          !props.acpStop?.pending &&
          (!props.canInterrupt || props.activeTurnId === undefined))
      }
      className={
        props.captureMode || props.submitAction === "interrupt"
          ? "size-8 shrink-0"
          : composerSubmitButtonClassName
      }
      onClick={props.submitAction === "interrupt" ? props.onInterrupt : undefined}
      status={
        props.acpStop?.pending
          ? "running"
          : props.state === "running" && props.hasComposerInput
            ? "idle"
            : props.state
      }
      type={props.submitAction === "interrupt" ? "button" : "submit"}
    >
      {props.captureMode ? (
        <Save aria-hidden="true" />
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
          (props.acpStop?.pending === true && !props.acpStop.stopping) ||
          (props.canInterrupt && !props.turnControlsDisabled && props.activeTurnId !== undefined)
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
                projectPathOpenAvailable={props.projectPathOpenAvailable}
                projectPathOpenDisabled={props.projectPathOpenDisabled}
                roots={props.projectRoots}
                selectedRootId={props.selectedProjectRootId}
              />
            }
          />
        )}
      >
        {/* 底栏挂载在终端面板时，留出阴影所需空间。 */}
        <div
          className={
            props.terminal && props.footerVisible
              ? "relative mx-auto w-full max-w-content pb-3"
              : "relative mx-auto w-full max-w-content"
          }
          ref={props.commandSurfaceRef}
        >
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
                    ) : queuedPrompt.status === "editing" &&
                      props.editingQueueId !== queuedPrompt.id ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        disabled={queueActionsDisabled || props.editingQueueId !== undefined}
                        onClick={() => {
                          props.editQueuedPrompt(queuedPrompt);
                        }}
                      >
                        {t("composer.resumeQueuedEdit")}
                      </Button>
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
              props.client.getTaskAttachmentUrl(projectId, taskId, id)
            }
            data-state={props.state}
            disabled={props.attachmentsDisabled}
            fileAccept={AGENT_FILE_ACCEPT}
            nativeDrop={props.nativeDrop}
            onDropError={props.onViewError}
            globalDrop
            imageAccept={AGENT_IMAGE_ACCEPT}
            largePasteCharacterThreshold={LARGE_PASTE_CHARACTER_THRESHOLD}
            maxFileSize={MAX_AGENT_FILE_BYTES}
            maxTextSize={MAX_AGENT_TEXT_BYTES}
            maxFileTotalSize={MAX_AGENT_FILE_TOTAL_BYTES}
            maxImageSize={MAX_AGENT_IMAGE_BYTES}
            maxImages={MAX_AGENT_IMAGES}
            maxImageTotalSize={MAX_AGENT_IMAGE_TOTAL_BYTES}
            multiple
            resetKey={props.composerScope}
            onAttachmentsChange={props.onAttachmentsChange}
            onCopiedAttachmentError={(count) => {
              props.onViewError(new Error(t("composer.pasteAttachmentsFailed", { count })));
            }}
            onError={(error) => {
              props.onViewError(new Error(error.message));
            }}
            onSubmit={props.onSubmit}
            pastedTextFileName={PASTED_TEXT_ATTACHMENT_NAME}
          >
            <ComposerAttachments
              getHostUrl={(id) => props.client.getProjectAttachmentUrl(props.projectId, id)}
            />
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
                  // 首次探测尚未返回时，回车不能把待补全的命令直接发给 Agent。
                  if (
                    props.commandPending &&
                    event.key === "Enter" &&
                    !isPromptInputNewlineShortcut(event)
                  ) {
                    event.preventDefault();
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
                placeholder={resolveComposerPlaceholder(props.taskId, t)}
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
                {!props.captureMode || props.captureSubmitVisible ? (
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
