import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { readExpandedProjectIds, resolveInitialProjectId } from "../project-sidebar-preferences.js";
import { useProjectActions, useProjectData } from "./project-context-state.js";
import { WorkbenchLoadError } from "./workbench-load-error.js";

export function WorkbenchIndex() {
  const { t } = useTranslation("common");
  const { error, isPending, projects } = useProjectData();
  const { retry } = useProjectActions();
  const navigate = useNavigate();
  const [expanded] = useState(() => readExpandedProjectIds(getDevicePreferenceStorage()));
  const projectId = resolveInitialProjectId(
    projects.map((project) => project.id),
    expanded,
  );

  useEffect(() => {
    // 目录读取失败时不能当作空目录跳转，否则重试成功后仍停留在临时会话。
    if (error !== null || isPending) return;
    void (projectId === undefined
      ? navigate({ replace: true, to: "/temporary" })
      : navigate({ params: { projectId }, replace: true, to: "/p/$projectId" }));
  }, [error, isPending, navigate, projectId]);

  if (error !== null) {
    return (
      <main className="flex h-full min-h-0">
        <WorkbenchLoadError failure="startup" onRetry={() => void retry()} />
      </main>
    );
  }
  // 默认项目与空工作区都由工作台路由接管。首页无需预先挂载设置查询和侧栏。
  return (
    <main className="grid h-full place-items-center text-sm text-muted-foreground">
      {t("app.loadingProjects")}
    </main>
  );
}
