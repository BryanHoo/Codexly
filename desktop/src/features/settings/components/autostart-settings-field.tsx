import { Switch } from "@codexly/ui/core/switch";
import { SettingsMutationStatus } from "@codexly/ui/core/settings-mutation-status";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getAutostartEnabled, setAutostartEnabled } from "@/platform/tauri/autostart-client.js";
import { useTranslation } from "@codexly/workbench/i18n";
import { Button } from "../../../shared/components/core/button.js";
import { SettingsField } from "@codexly/workbench/views/global-settings-fields";

const queryKey = ["desktop-autostart"] as const;

export function AutostartSettingsField() {
  const { t } = useTranslation("settings");
  const client = useQueryClient();
  // 仅在进入设置或窗口重新聚焦时查询，允许同步系统外部修改，不增加后台轮询。
  const settings = useQuery({
    queryKey,
    queryFn: getAutostartEnabled,
    staleTime: 0,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const change = useMutation({
    mutationFn: setAutostartEnabled,
    meta: { actionNotification: false },
    onMutate: () => client.cancelQueries({ queryKey }),
    onSuccess: (enabled) => client.setQueryData(queryKey, enabled),
    onSettled: () => client.invalidateQueries({ queryKey }),
  });
  const enabled = settings.data === true;
  return (
    <>
      <SettingsMutationStatus
        mutation={change}
        labels={{
          saving: t("actions.saving"),
          saved: t("actions.saved"),
          saveError: t("errors.save"),
          retry: t("common:actions.retry"),
        }}
        onRetry={() => change.mutate(change.variables ?? !enabled)}
      />
      <SettingsField label={t("general.autostart")} description={t("general.autostartDescription")}>
        <div className="flex max-w-md flex-col items-end gap-1">
          <Switch
            aria-label={t("general.autostart")}
            checked={enabled}
            aria-busy={settings.isFetching || change.isPending}
            disabled={settings.isPending || settings.isError || change.isPending}
            onCheckedChange={(value) => {
              change.mutate(value);
            }}
          />
          {settings.isError ? (
            <div role="alert" className="text-body-small text-danger">
              {t("general.autostartLoadError")}
              <Button
                variant="ghost"
                type="button"
                disabled={settings.isFetching}
                onClick={() => void settings.refetch()}
              >
                {t("common:actions.retry")}
              </Button>
            </div>
          ) : null}
        </div>
      </SettingsField>
    </>
  );
}
