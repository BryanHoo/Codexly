import { AsyncQuestionnaireCard } from "@codexly/ui/core/async-questionnaire-card";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import type { AsyncQuestionGroup } from "@codexly/protocol";

import { useAgentTranslation } from "../agent/locale.js";
import { useAsyncQuestionSession } from "./async-question-session.js";
import { Button } from "./button.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip.js";
import { AsyncQuestions } from "./async-questions.js";

export function AsyncQuestionDock({
  groups: pending,
  dismiss,
  dismissing,
}: Readonly<{
  groups: readonly AsyncQuestionGroup[];
  dismiss: (ids: readonly string[]) => Promise<void>;
  dismissing: boolean;
}>) {
  const { t } = useAgentTranslation();
  const { enabled } = useAsyncQuestionSession();
  const [selectedKey, setSelectedKey] = useState<string>();
  const selectedIndex = Math.max(
    0,
    pending.findIndex((entry) => entry.id === selectedKey),
  );
  const selected = pending[selectedIndex];
  if (selected === undefined) return null;

  return (
    <AsyncQuestionnaireCard
      className="mb-2"
      title={t("asyncQuestions.pendingCount", { count: pending.length })}
      label={t("asyncQuestions.pending")}
      collapse={t("asyncQuestions.collapse")}
      expand={t("asyncQuestions.expand")}
      close={{
        label: t("asyncQuestions.close"),
        disabled: !enabled || dismissing || !pending.some((group) => group.status === "pending"),
        resetCollapse: true,
        onClick: () => {
          void dismiss(
            pending.filter((group) => group.status === "pending").map((group) => group.id),
          );
        },
      }}
      showTooltips
      headerActions={
        pending.length < 2 ? null : (
          <>
            <DockButton
              label={t("asyncQuestions.previous")}
              disabled={selectedIndex === 0}
              onClick={() => {
                setSelectedKey(pending[selectedIndex - 1]?.id);
              }}
            >
              <ChevronLeft className="size-3.5" />
            </DockButton>
            <span className="min-w-8 text-center text-caption tabular-nums">
              {selectedIndex + 1}/{pending.length}
            </span>
            <DockButton
              label={t("asyncQuestions.next")}
              disabled={selectedIndex === pending.length - 1}
              onClick={() => {
                setSelectedKey(pending[selectedIndex + 1]?.id);
              }}
            >
              <ChevronRight className="size-3.5" />
            </DockButton>
          </>
        )
      }
    >
      {selected.status === "answering" ? (
        <p role="status" className="mb-2 text-label">
          {t("asyncQuestions.deliveryPending")}
        </p>
      ) : null}
      <AsyncQuestions key={selected.id} item={selected} />
    </AsyncQuestionnaireCard>
  );
}

function DockButton({
  label,
  disabled,
  onClick,
  children,
}: Readonly<{
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}>) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-toolbar"
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
