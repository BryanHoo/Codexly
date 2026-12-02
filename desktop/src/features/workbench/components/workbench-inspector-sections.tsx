import { Bot } from "lucide-react";
import { InspectorSection } from "@codexly/ui/core/inspector-section";
export { InspectorSection } from "@codexly/ui/core/inspector-section";

import { i18n } from "../../../i18n/i18n.js";
import { Task, TaskTrigger } from "../../../shared/components/agent/task.js";
import { Button } from "../../../shared/components/core/button.js";
import {
  formatSubagentModel,
  toSubagentTaskStatus,
  type SubagentContextEntry,
  type SubagentSelection,
} from "./subagent.js";
export function SubagentSection({
  onOpenSubagent,
  subagents,
}: Readonly<{
  onOpenSubagent: (selection: SubagentSelection) => void;
  subagents: readonly SubagentContextEntry[];
}>) {
  return (
    <InspectorSection
      action={
        <span className="inspector-count-pill">
          {i18n.t("inspector.subagentCount", {
            count: subagents.length,
            ns: "conversation",
          })}
        </span>
      }
      icon={<Bot className="size-3.5" />}
      title={i18n.t("inspector.subagents", { ns: "conversation" })}
    >
      <section aria-label={i18n.t("inspector.subagents", { ns: "conversation" })}>
        <div className="space-y-1">
          {subagents.map((subagent) => {
            const metadata = [
              subagent.model === undefined ? undefined : formatSubagentModel(subagent.model),
              subagent.reasoningEffort,
              subagent.message,
            ].filter((value): value is string => value !== undefined);
            return (
              <Button
                variant="ghost"
                aria-haspopup="dialog"
                aria-label={i18n.t("inspector.subagentOutput", {
                  nickname: subagent.nickname,
                  ns: "conversation",
                })}
                className="inspector-card h-auto w-full flex-col items-stretch justify-start gap-0 px-2.5 py-0.5 text-left transition-colors hover:bg-control-hover focus-visible:shadow-focus focus-visible:outline-none"
                key={subagent.taskId}
                onClick={(event) => {
                  // Safari 点击按钮不会自动聚焦；打开前明确记录入口，关闭弹窗后可恢复焦点。
                  event.currentTarget.focus({ preventScroll: true });
                  onOpenSubagent({
                    status: subagent.status,
                    taskId: subagent.taskId,
                    ...(subagent.embedded ? { embedded: subagent.embedded } : {}),
                  });
                }}
                type="button"
              >
                <Task collapsible={false} status={toSubagentTaskStatus(subagent.status)}>
                  <TaskTrigger title={subagent.nickname} />
                </Task>
                {metadata.length === 0 ? null : (
                  <p className="line-clamp-2 break-words pb-1.5 text-caption text-muted-foreground">
                    {metadata.join(" · ")}
                  </p>
                )}
              </Button>
            );
          })}
        </div>
      </section>
    </InspectorSection>
  );
}
