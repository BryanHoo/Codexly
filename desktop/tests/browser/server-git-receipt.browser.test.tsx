import { ServerScopeContext } from "@codexly/ui/core/server-scope";
import { TooltipProvider } from "@codexly/ui/core/tooltip";
import { i18n } from "@codexly/workbench/i18n";
import { CommitChangesPanel } from "@codexly/workbench/views/commit-changes-panel";
import { expect, it, vi } from "vitest";
import { render } from "./render-component.js";
import "../../src/shared/styles/globals.css";

it("同路径和分支的 Git 推送结果与草稿只在各自服务器恢复", async () => {
  await i18n.changeLanguage("zh-CN");
  const server = {
    id: crypto.randomUUID(),
    name: "开发机",
    enabled: true,
    address: "http://192.168.1.2:3434",
  };
  const scope = crypto.randomUUID();
  const panel = (remote: boolean, pushed = false) => (
    <ServerScopeContext value={remote ? server : undefined}>
      <div style={{ height: 600, width: 420 }}>
        <TooltipProvider>
          <CommitChangesPanel
            draftScope={scope}
            gitStatus={{
              branch: "main",
              branches: [],
              baseBranches: [],
              repositoryMode: "root",
              snapshot: "a".repeat(64),
              staged: [],
              unstaged: [{ path: "file.ts", kind: "update", diff: "" }],
            }}
            pushResult={pushed ? { branch: "main", pushStatus: "pushed", pushError: null } : null}
            onCommit={vi.fn()}
            onPush={vi.fn()}
            onOpenFileDiff={vi.fn()}
          />
        </TooltipProvider>
      </div>
    </ServerScopeContext>
  );
  {
    await using first = await render(panel(true, true));
    await first.getByRole("textbox", { name: "提交信息", exact: true }).fill("远端草稿");
    await expect.element(first.getByText("已推送到远端")).toBeVisible();
  }
  {
    await using local = await render(panel(false));
    await expect
      .element(local.getByRole("textbox", { name: "提交信息", exact: true }))
      .toHaveValue("");
    await expect.element(local.getByText("已推送到远端")).not.toBeInTheDocument();
  }
  await using remote = await render(panel(true));
  await expect
    .element(remote.getByRole("textbox", { name: "提交信息", exact: true }))
    .toHaveValue("远端草稿");
  await expect.element(remote.getByText("已推送到远端")).toBeVisible();
});
