import { useTranslation } from "react-i18next";
import { Button } from "@codexly/ui/core/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@codexly/ui/core/dialog";
import { BingBackgroundSettings } from "./bing-background-settings.js";
import { CustomBackgroundGallery } from "./custom-background-gallery.js";
import type { WorkbenchBackgroundSettingsProps } from "../workbench-background-preference.js";

export function BackgroundImagePicker({
  onClose,
  ...props
}: WorkbenchBackgroundSettingsProps & Readonly<{ onClose: () => void }>) {
  const { t } = useTranslation("settings");
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent closeLabel={t("wallpaper.closePicker")} className="wallpaper-picker">
        <DialogHeader className="gap-1">
          <DialogTitle>{t("wallpaper.choose")}</DialogTitle>
          <DialogDescription>{t("wallpaper.pickerDescription")}</DialogDescription>
        </DialogHeader>
        <div className="wallpaper-picker-body">
          {props.preference.mode === "bing" ? (
            <BingBackgroundSettings
              preference={props.preference}
              onChange={props.onPreferenceChange}
            />
          ) : (
            <CustomBackgroundGallery {...props} />
          )}
        </div>
        <DialogFooter className="border-t border-separator pt-4">
          <Button variant="outline" onClick={onClose}>
            {t("wallpaper.done")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
