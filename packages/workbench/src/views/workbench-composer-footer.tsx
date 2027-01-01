import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useRevealSplitComposer } from "@codexly/ui/core/split-composer";
import { ComposerModelStatus } from "@codexly/ui/core/composer-model-status";
import { Context, ContextTrigger } from "@codexly/ui/agent/context";
import { ComposerBranchSwitcher } from "./composer-branch-switcher.js";
import { ProjectTodoList } from "@codexly/ui/core/project-todo-controls";
import type { WorkbenchComposerViewProps } from "../workbench-composer-view-contracts.js";

export function WorkbenchComposerFooter({
  props,
  rootControls,
  controls,
  collapsed,
}: Readonly<{
  props: WorkbenchComposerViewProps;
  rootControls: ReactNode;
  controls: ReactNode;
  collapsed: boolean;
}>) {
  const { t, i18n } = useTranslation("workbench");
  const revealComposer = useRevealSplitComposer();
  if (!props.footerVisible) return null;
  const bar = (
    <div className="workbench-status-bar mx-auto w-full max-w-content min-w-0 gap-3 px-1 text-caption text-muted-foreground">
      {props.projectToolsEnabled ? (
        <>
          <div className="flex min-w-0 shrink items-center gap-0.5">
            <ComposerBranchSwitcher
              disabled={props.isSubmitting}
              {...(props.workspace === undefined ? {} : { workspace: props.workspace })}
              creatingBranch={props.creatingBranch}
              gitStatus={props.gitStatus}
              onBranchChange={props.onBranchChange}
              onBranchCreate={props.onBranchCreate}
              switchingBranch={props.switchingBranch}
            />
          </div>
          {rootControls}
          {props.terminal?.trigger}
        </>
      ) : null}
      {collapsed && props.activeSettings ? (
        <ComposerModelStatus
          modelLabel={props.selectedModel?.displayName ?? props.activeSettings.model}
          effortLabel={props.selectedReasoningEffort ?? props.activeSettings.reasoningEffort}
        />
      ) : null}
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {props.projectToolsEnabled && !props.captureMode ? (
          <ProjectTodoList
            t={t}
            language={i18n.language}
            composerHasInput={props.hasComposerInput}
            onDelete={props.onProjectTodoDelete}
            onRestore={(todoId) => {
              props.onProjectTodoRestore(todoId);
              revealComposer?.();
            }}
            projectName={props.projectName}
            todos={props.projectTodos}
          />
        ) : null}
        {props.acp?.quotaControl}
        <Context
          maxTokens={props.contextUsage?.contextWindow}
          usedTokens={props.contextUsage?.usedTokens}
        >
          <ContextTrigger />
        </Context>
        {controls}
      </div>
    </div>
  );
  const Footer = props.terminal?.Footer;
  return Footer ? <Footer>{bar}</Footer> : bar;
}
