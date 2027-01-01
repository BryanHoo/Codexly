import { useMemo, useState } from "react";
import type { AcpPlanScheduleField } from "@codexly/ui/core/acp-plan-contract";
import { ScheduledTaskScheduleFields } from "./scheduled-task-schedule-fields.js";
import { ScheduledTaskPreview } from "./scheduled-task-preview.js";
import { useSchedulePreview } from "../use-schedule-preview.js";
import {
  scheduleToDraft,
  draftToSchedule,
  scheduleDraftError,
} from "../scheduled-task-schedule.js";

/** 保留原规则直到用户编辑，并复用历史频率字段和下一次执行预览。 */
export const AcpPlanScheduleFieldAdapter: AcpPlanScheduleField = ({
  value,
  disabled,
  preview,
  onChange,
}) => {
  const [draft, setDraft] = useState(() => scheduleToDraft(value));
  const [edited, setEdited] = useState(false);
  const schedule = useMemo(() => (edited ? draftToSchedule(draft) : value), [edited, draft, value]);
  const result = useSchedulePreview(schedule, preview);
  return (
    <fieldset disabled={disabled}>
      <div className="scheduled-task-fields">
        <ScheduledTaskScheduleFields
          schedule={draft}
          onChange={(next) => {
            setDraft(next);
            setEdited(true);
            onChange(draftToSchedule(next));
          }}
        />
      </div>
      <ScheduledTaskPreview
        schedule={draft}
        {...result}
        error={edited && !schedule ? (scheduleDraftError(draft) ?? "scheduleInvalid") : undefined}
      />
    </fieldset>
  );
};
