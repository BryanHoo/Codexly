import { Button } from "./button.js";

export function ProjectSourceError({
  message,
  retryLabel,
  onRetry,
  compact = false,
}: Readonly<{ message: string; retryLabel: string; onRetry?: () => void; compact?: boolean }>) {
  return (
    <div
      data-project-source-error=""
      className={
        compact
          ? "flex shrink-0 items-start gap-3 rounded-control bg-control px-3 py-2 text-body-small text-muted-foreground"
          : "flex min-h-48 flex-col items-center justify-center gap-3 px-4 text-center text-body-small text-muted-foreground"
      }
    >
      <p role="alert" className={compact ? "min-w-0 flex-1" : "max-w-md"}>
        {message}
      </p>
      {onRetry ? (
        <Button type="button" size={compact ? "toolbar" : "sm"} variant="outline" onClick={onRetry}>
          {retryLabel}
        </Button>
      ) : null}
    </div>
  );
}
