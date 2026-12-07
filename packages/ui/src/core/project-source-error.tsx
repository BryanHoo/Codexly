import { Button } from "./button.js";

export function ProjectSourceError({
  message,
  retryLabel,
  onRetry,
}: Readonly<{ message: string; retryLabel: string; onRetry?: () => void }>) {
  return (
    <div className="flex min-h-48 flex-col items-center justify-center gap-3 px-4 text-center text-body-small text-muted-foreground">
      <p role="alert" className="max-w-md">
        {message}
      </p>
      {onRetry ? (
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          {retryLabel}
        </Button>
      ) : null}
    </div>
  );
}
