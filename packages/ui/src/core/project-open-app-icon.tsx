import type { ProjectOpenApp, ProjectOpenAppKind } from "@codexly/protocol";
import { Code2, ExternalLink, FolderOpen, Terminal, Wrench } from "lucide-react";
import { useState } from "react";

const fallbackIcons = {
  editor: Code2,
  "file-manager": FolderOpen,
  "system-default": ExternalLink,
  terminal: Terminal,
  tool: Wrench,
} as const satisfies Record<ProjectOpenAppKind, typeof Code2>;

export function ProjectOpenAppIcon({
  app,
  className = "",
  size = 16,
}: Readonly<{
  app: Pick<ProjectOpenApp, "kind" | "iconDataUrl"> | undefined;
  className?: string;
  size?: 14 | 16;
}>) {
  const icon = app?.iconDataUrl;
  const [failedIcon, setFailedIcon] = useState<string>();
  const classes = `${size === 14 ? "size-3.5" : "size-4"} shrink-0 ${className}`;

  // 仅渲染能力响应中的内联图标。旧宿主或图片解码失败时保留原有的类型图标。
  if (
    icon !== undefined &&
    icon !== failedIcon &&
    /^data:image\/(?:png|svg\+xml);base64,/u.test(icon)
  ) {
    return (
      <img
        alt=""
        aria-hidden="true"
        className={`${classes} object-contain`}
        height={size}
        onError={() => {
          setFailedIcon(icon);
        }}
        src={icon}
        width={size}
      />
    );
  }

  const Icon = app === undefined ? FolderOpen : fallbackIcons[app.kind];
  return <Icon aria-hidden="true" className={classes} />;
}
