import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "./button.js";
import { Dialog, DialogContent, DialogTitle } from "./dialog.js";

export function AppReleaseNotesDialog({
  changelogUrl,
  children,
  closeLabel,
  moreLabel,
  onClose,
  open,
  title,
}: Readonly<{
  changelogUrl: string;
  children: ReactNode;
  closeLabel: string;
  moreLabel: string;
  onClose: () => void;
  open: boolean;
  title: string;
}>) {
  return (
    <Dialog
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      open={open}
    >
      <DialogContent
        closeLabel={closeLabel}
        aria-labelledby="app-release-notes-title"
        className="max-h-[min(80dvh,40rem)] max-w-2xl grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden p-0"
      >
        <header className="flex items-center gap-3 px-5 pt-5">
          <DialogTitle className="min-w-0 flex-1" id="app-release-notes-title">
            {title}
          </DialogTitle>
        </header>
        <div className="min-h-0 overflow-y-auto border-t border-separator px-5 py-4">
          {children}
        </div>
        <footer className="flex justify-end border-t border-separator px-5 py-3">
          <Button asChild size="sm" variant="link">
            <a href={changelogUrl} rel="noopener noreferrer" target="_blank">
              {moreLabel}
              <ExternalLink aria-hidden="true" data-icon="inline-end" />
            </a>
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
