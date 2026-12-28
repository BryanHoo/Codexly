import { useRef, useState, type ReactNode } from "react";
import type { SubagentSelection } from "@codexly/frontend-core/subagents";
import { Button } from "../core/button.js";
import { useAgentTranslation } from "./locale.js";
import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput } from "./tool.js";
import { Dialog } from "../core/dialog.js";
import { OperationDetailsDialogContent } from "./tool-details.js";
import { operationTitleKeys } from "@codexly/frontend-core/subagent-operation";

/** 时间线和检查栏共用弹窗。关闭时只回到发起操作的位置，定位请求时交给原卡片接管焦点。 */
export function SubagentDialog({
  selection,
  title,
  closeLabel,
  onClose,
  onLocateRequest,
  children,
}: {
  selection: SubagentSelection;
  title: string;
  closeLabel: string;
  onClose: () => void;
  onLocateRequest?: ((requestId: string) => void) | undefined;
  children: ReactNode;
}) {
  const { t } = useAgentTranslation();
  const [returnFocus] = useState(() => {
    const trigger =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    // 详情打开期间，最后一名成员完成后可能自动收起，保留组标题作为键盘返回位置。
    const group = trigger
      ?.closest("[data-subagent]")
      ?.querySelector<HTMLButtonElement>(":scope > button");
    return () => {
      (trigger?.isConnected ? trigger : group)?.focus({ preventScroll: true });
    };
  });
  const locate = useRef<string | null>(null);
  const requestId = selection.requestId;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <OperationDetailsDialogContent
        title={[selection.path, title].filter(Boolean).join(" / ")}
        closeLabel={closeLabel}
        data-subagent-output-dialog=""
        followOutput
        headerAction={
          requestId && onLocateRequest ? (
            <Button
              type="button"
              size="sm"
              className="self-start"
              onClick={() => {
                locate.current = requestId;
                onClose();
              }}
            >
              {t(selection.status === "approval" ? "subagent.goApproval" : "subagent.goAnswer")}
            </Button>
          ) : null
        }
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (locate.current && onLocateRequest) onLocateRequest(locate.current);
          else returnFocus();
        }}
      >
        {children}
        {selection.operations?.length ? (
          <Tool>
            <ToolHeader title={t("subagent.activity")} />
            <ToolContent>
              {selection.operations.map(({ key, item }) => (
                <Tool key={key}>
                  <ToolHeader
                    title={
                      Object.hasOwn(operationTitleKeys, item.name)
                        ? t(operationTitleKeys[item.name as keyof typeof operationTitleKeys])
                        : item.name
                    }
                  />
                  <ToolContent>
                    {item.input === undefined ? null : <ToolInput input={item.input} />}
                    <ToolOutput output={item.output} errorText={undefined} />
                  </ToolContent>
                </Tool>
              ))}
            </ToolContent>
          </Tool>
        ) : null}
      </OperationDetailsDialogContent>
    </Dialog>
  );
}
