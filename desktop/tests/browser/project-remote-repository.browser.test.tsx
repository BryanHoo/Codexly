import { describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "./render-component.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  ProjectQuickOpenMenu as Quick,
  ProjectOpenContextMenuItems as ContextItems,
  ProjectOpenDropdownMenuItems as DropdownItems,
} from "@codexly/workbench/views/project-open-menu";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { handleExternalLink } from "../../src/platform/tauri/external-url.js";
import "@codexly/workbench/i18n";
import { ContextMenu, ContextMenuTrigger } from "@codexly/ui/core/context-menu";
import { DropdownMenu, DropdownMenuTrigger } from "@codexly/ui/core/dropdown-menu";
import "../../src/shared/styles/globals.css";

const mocks = vi.hoisted(() => ({
  getProjectGitStatus: vi.fn(),
  pushProjectCommits: vi.fn(),
}));
vi.mock("@codexly/workbench/views/project-context-state", () => ({
  useWorkbenchClient: () => mocks,
}));

async function assertNoRepository(item: ReturnType<typeof page.getByRole>) {
  await expect.element(item).not.toBeInTheDocument();
  expect(mocks.pushProjectCommits).not.toHaveBeenCalled();
}
async function assertNoRemote(item: ReturnType<typeof page.getByRole>) {
  await expect.element(item).toHaveAttribute("data-disabled");
}

describe("远程仓库入口", () => {
  it.each(["quick", "context", "dropdown"] as const)(
    "%s 菜单转换 SSH 地址并打开",
    async (entry) => {
      const cache = new QueryClient();
      const target = { projectId: "remote-project", rootPath: "/repo" };
      cache.setQueryData(["projects", target.projectId, target.rootPath, "git-status"], {
        repositoryMode: "root",
        branch: "main",
        snapshot: "a".repeat(64),
      });
      mocks.pushProjectCommits.mockResolvedValue({
        remoteState: {
          remote: "origin",
          remotes: [{ name: "origin", url: "git@github.com:team/repo.git" }],
        },
      });
      mocks.pushProjectCommits.mockClear();
      const props = {
        apps: [],
        isPending: false,
        onSelect: vi.fn(),
        onReference: vi.fn(),
        remote: target,
        target: {
          absolutePath: "/repo",
          path: "/repo",
          relativePath: ".",
          type: "directory" as const,
        },
      };
      await using screen = await render(
        <QueryClientProvider client={cache}>
          {entry === "quick" ? (
            <Quick {...props} isDetecting={false} />
          ) : entry === "context" ? (
            <ContextMenu>
              <ContextMenuTrigger asChild>
                <button>根菜单</button>
              </ContextMenuTrigger>
              <ContextItems {...props} />
            </ContextMenu>
          ) : (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button>根菜单</button>
              </DropdownMenuTrigger>
              <DropdownItems {...props} />
            </DropdownMenu>
          )}
        </QueryClientProvider>,
      );
      expect(mocks.pushProjectCommits).not.toHaveBeenCalled();
      if (entry === "quick") {
        await screen.getByRole("button", { name: /选择打开方式|Choose how to open/u }).click();
      }
      if (entry !== "quick")
        await screen
          .getByRole("button", { name: "根菜单" })
          .click({ button: entry === "context" ? "right" : "left" });
      const item = page.getByRole("menuitem", { name: /打开远程仓库|Open remote repository/u });
      await expect.element(item).toBeEnabled();
      expect(mocks.pushProjectCommits).toHaveBeenCalledWith(target.projectId, target.rootPath, {
        action: "inspect",
        expectedSnapshot: "a".repeat(64),
      });
      const url = "https://github.com/team/repo";
      await expect.element(item).toHaveAttribute("href", url);
      await expect.element(item).toHaveAttribute("target", "_blank");
      const invoke = vi.fn().mockResolvedValue(undefined);
      mockIPC(invoke);
      window.addEventListener("click", handleExternalLink);
      try {
        await item.click();
        expect(invoke).toHaveBeenCalledExactlyOnceWith("open_external_url", {url});
      } finally {
        window.removeEventListener("click", handleExternalLink);
        clearMocks();
      }
      await screen.unmount();
      cache.clear();
    },
  );
  it.each(["none", "children", "root"])(
    "仓库模式 %s 正确控制显隐和无远端禁用",
    async (repositoryMode) => {
      const cache = new QueryClient();
      const target = { projectId: "plain", rootPath: "/plain" };
      cache.setQueryData(["projects", target.projectId, target.rootPath, "git-status"], {
        repositoryMode,
        branch: null,
        snapshot: "b".repeat(64),
      });
      mocks.pushProjectCommits.mockClear();
      mocks.pushProjectCommits.mockResolvedValue({ remoteState: { remote: null, remotes: [] } });
      await using screen = await render(
        <QueryClientProvider client={cache}>
          <DropdownMenu open>
            <DropdownItems
              apps={[]}
              isPending={false}
              onSelect={vi.fn()}
              onReference={vi.fn()}
              remote={target}
              target={{
                absolutePath: "/plain",
                path: "/plain",
                relativePath: ".",
                type: "directory",
              }}
            />
          </DropdownMenu>
        </QueryClientProvider>,
      );
      const item = page.getByRole("menuitem", { name: /打开远程仓库|Open remote repository/u });
      await (repositoryMode === "root" ? assertNoRemote : assertNoRepository)(item);
      expect(mocks.getProjectGitStatus).not.toHaveBeenCalled();
      await screen.unmount();
      cache.clear();
    },
  );
});
