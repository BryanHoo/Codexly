export function TaskTurnError({
  message,
  detail,
}: Readonly<{
  message: string;
  detail: string | undefined;
}>) {
  return (
    <div
      className="rounded-surface bg-control px-3 py-2 text-label leading-5 [overflow-wrap:anywhere]"
      role="alert"
    >
      <p className="text-danger">{message}</p>
      {detail && detail !== message ? (
        <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{detail}</p>
      ) : null}
    </div>
  );
}
