import {useTranslation} from "../../../i18n/i18n.js";
import { useRevealSplitComposer } from "@codexly/ui/core/split-composer";
import { ComposerModelStatus } from "@codexly/ui/core/composer-model-status";
import type { ReactNode } from "react";
import { Context, ContextTrigger } from "../../../shared/components/agent/context.js";
import { TerminalFooter } from "../../terminal/components/terminal-context.js";
import { TerminalStatusTrigger } from "../../terminal/components/terminal-status-trigger.js";
import { ComposerBranchSwitcher } from "./composer-branch-switcher.js";
import { ProjectTodoList } from "@codexly/ui/core/project-todo-controls";
import type { WorkbenchComposerViewProps } from "./workbench-composer-view-contracts.js";

export function WorkbenchComposerFooter({ props, rootControls, controls, collapsed }: { props: WorkbenchComposerViewProps; rootControls: ReactNode; controls: ReactNode; collapsed: boolean }) {
  const {t,i18n}=useTranslation("workbench");
  const revealComposer = useRevealSplitComposer();
  if (!props.footerVisible) return null;
  return <TerminalFooter><div className="workbench-status-bar mx-auto w-full max-w-content min-w-0 gap-3 px-1 text-caption text-muted-foreground">
    {props.projectToolsEnabled ? <>
      <div className="flex min-w-0 shrink items-center gap-0.5"><ComposerBranchSwitcher
              disabled={props.isSubmitting}
              {...(props.workspace === undefined ? {} : { workspace: props.workspace })}
        creatingBranch={props.creatingBranch} gitStatus={props.gitStatus}
        onBranchChange={props.onBranchChange} onBranchCreate={props.onBranchCreate}
        switchingBranch={props.switchingBranch}
      /></div>
      {rootControls}
      <TerminalStatusTrigger />
    </> : null}
    {collapsed && props.activeSettings ? <ComposerModelStatus
      modelLabel={props.selectedModel?.displayName ?? props.activeSettings.model}
      effortLabel={props.selectedReasoningEffort ?? props.activeSettings.reasoningEffort}
    /> : null}
    <div className="ml-auto flex shrink-0 items-center gap-1">
      {props.captureMode || !props.projectToolsEnabled ? null : <ProjectTodoList t={t} language={i18n.language} composerHasInput={props.hasComposerInput} todos={props.projectDrafts} onDelete={props.onProjectDraftDelete} onRestore={(draftId) => { props.onProjectDraftRestore(draftId); revealComposer?.(); }} projectName={props.projectName} />}
      {props.acp?.quotaControl}
      <Context maxTokens={props.contextUsage?.contextWindow} usedTokens={props.contextUsage?.usedTokens}><ContextTrigger /></Context>
      {controls}
    </div>
  </div></TerminalFooter>;
}
