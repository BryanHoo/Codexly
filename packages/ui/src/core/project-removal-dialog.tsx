import { useState } from "react";
import { Button } from "./button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./dialog.js";

type Props = Readonly<{
  isPending: boolean;
  onClose: () => void;
  onRemove: (permanent: boolean) => void;
  closeLabel: string;
  cancelLabel: string;
  removeLabel: string;
  removeDescription: string;
  deleteLabel: string;
  deleteDescription: string;
}>;

export function ProjectRemovalDialog(props: Props) {
  const { isPending, onClose, onRemove, removeLabel, deleteLabel } = props;
  const [permanent, setPermanent] = useState(false);
  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !isPending) {
          onClose();
        }
      }}
      open
    >
      <DialogContent
        closeLabel={props.closeLabel}
        closeDisabled={isPending}
        aria-labelledby="project-remove-title"
        className="max-w-96 p-5"
        onEscapeKeyDown={(event) => {
          if (isPending) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (isPending) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle id="project-remove-title">
            {permanent ? deleteLabel : removeLabel}
          </DialogTitle>
          <DialogDescription aria-live="polite">
            {permanent ? props.deleteDescription : props.removeDescription}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="pt-1">
          {!permanent && (
            <Button
              className="text-danger sm:mr-auto"
              disabled={isPending}
              size="sm"
              type="button"
              variant="ghost"
              onClick={() => {
                setPermanent(true);
              }}
            >
              {deleteLabel}
            </Button>
          )}
          <Button disabled={isPending} onClick={onClose} size="sm" type="button" variant="ghost">
            {props.cancelLabel}
          </Button>
          <Button
            disabled={isPending}
            onClick={() => {
              onRemove(permanent);
            }}
            size="sm"
            type="button"
            variant={permanent ? "destructive" : "default"}
          >
            {permanent ? deleteLabel : removeLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
