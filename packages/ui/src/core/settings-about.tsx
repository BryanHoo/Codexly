import { GitFork } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";

import { Button } from "./button.js";
import { SettingsCard, SettingsGroup } from "./settings-group.js";

const repositoryUrl = "https://github.com/BryanHoo/Codexly";

export function SettingsAbout({
  title,
  description,
  productDescription,
  version,
  updateTitle,
  contactTitle,
  issueTitle,
  issueDescription,
  issueAction,
  onOpenLink,
  diagnostics,
  children,
}: Readonly<{
  title: string;
  description: string;
  productDescription: string;
  version: ReactNode;
  updateTitle: string;
  contactTitle: string;
  issueTitle: string;
  issueDescription: string;
  issueAction: string;
  onOpenLink?: (event: MouseEvent<HTMLAnchorElement>, href: string) => void;
  diagnostics: ReactNode;
  children: ReactNode;
}>) {
  const issueUrl = `${repositoryUrl}/issues/new/choose`;
  return (
    <section id="settings-panel-about">
      <h1 className="text-xl font-semibold">{title}</h1>
      <p className="mt-1 mb-6 text-body-small text-muted-foreground">{description}</p>
      <div className="grid gap-6">
        <SettingsCard>
          <div className="flex flex-wrap items-center justify-between gap-4 py-4">
            <div className="flex min-w-0 items-center gap-3">
              <img
                alt=""
                className="size-12 shrink-0"
                height={48}
                src="/brand/codexly-mark.svg"
                width={48}
              />
              <div className="min-w-0">
                <p className="text-body font-semibold">Codexly</p>
                <p className="text-body-small text-muted-foreground">{productDescription}</p>
                <p className="mt-1 text-label text-muted-foreground tabular-nums">{version}</p>
              </div>
            </div>
            <Button asChild size="sm" variant="outline">
              <a
                href={repositoryUrl}
                onClick={(event) => onOpenLink?.(event, repositoryUrl)}
                rel="noopener noreferrer"
                target="_blank"
              >
                <GitFork aria-hidden="true" data-icon="inline-start" />
                GitHub
              </a>
            </Button>
          </div>
        </SettingsCard>
        <SettingsGroup title={updateTitle}>{children}</SettingsGroup>
        <SettingsGroup title={contactTitle}>
          <div className="settings-field-row flex min-h-14 flex-wrap items-center justify-between gap-3 py-3">
            <div>
              <p className="text-body-small font-medium">{issueTitle}</p>
              <p className="mt-0.5 text-label text-muted-foreground">{issueDescription}</p>
            </div>
            <Button asChild size="sm" variant="outline">
              <a
                href={issueUrl}
                onClick={(event) => onOpenLink?.(event, issueUrl)}
                rel="noopener noreferrer"
                target="_blank"
              >
                <GitFork aria-hidden="true" data-icon="inline-start" />
                {issueAction}
              </a>
            </Button>
          </div>
          {diagnostics}
        </SettingsGroup>
      </div>
    </section>
  );
}
