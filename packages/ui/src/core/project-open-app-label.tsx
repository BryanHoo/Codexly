export function ProjectOpenAppLabel({
  app,
  fallback,
}: Readonly<{ app: { id: string; name: string } | undefined; fallback: string }>) {
  return (
    <span className="hidden min-w-0 truncate sm:inline">
      {app?.id === "visual-studio-code" ? "VS Code" : (app?.name ?? fallback)}
    </span>
  );
}
