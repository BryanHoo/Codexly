import { Toaster } from "@codexly/ui/core/toaster";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page } from "vitest/browser";
import { afterEach, expect, it, vi } from "vitest";
import { render } from "../../../../tests/browser/render-component.js";
import { I18nextProvider, i18n } from "@codexly/workbench/i18n";
import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import { ProjectDirectoryPickerDialog } from "@codexly/workbench/views/project-directory-picker-dialog";
import { ProjectCreateDialog } from "@codexly/workbench/views/project-create-dialog";
import "../../../shared/styles/globals.css";

afterEach(() => {
  localStorage.removeItem("codexly:desktop:new-project-parent:v1");
  localStorage.removeItem("codexly:new-project-parent:v1");
});

it("keeps the folder name when returning from the parent picker and requires explicit reuse", async () => {
  await i18n.changeLanguage("zh-CN");
  localStorage.setItem("codexly:desktop:new-project-parent:v1", "/work");
  const client = {
    listProjectDirectories: vi.fn(async () => ({ path: "/work", parentPath: "/", roots: [], entries: [{ name: "apps", path: "/work/apps" }] })),
    createProjectDirectory: vi.fn(async () => ({ path: "/work/demo", status: "exists-directory" as const })),
  };
  const onAdd = vi.fn(async () => true);
  const onClose = vi.fn();
  await using screen = await render(<I18nextProvider i18n={i18n}><QueryClientProvider client={new QueryClient()}><TooltipProvider>
    <Toaster />
    <ProjectCreateDialog client={client} onAdd={onAdd} onClose={onClose} />
  </TooltipProvider></QueryClientProvider></I18nextProvider>);
  expect(client.listProjectDirectories).toHaveBeenCalledWith("/work", expect.anything());
  await screen.getByRole("textbox", { name: "文件夹名称" }).fill("demo");
  await screen.getByRole("button", { name: "选择…" }).click();
  await expect.element(screen.getByRole("dialog", { name: "选择父文件夹" })).toBeVisible();
  await screen.getByRole("button", { name: "关闭", exact: true }).click();
  await expect.element(screen.getByRole("textbox", { name: "文件夹名称" })).toHaveValue("demo");
  await expect.poll(() => getComputedStyle(document.querySelector('[role="dialog"]')!).opacity).toBe("1");
  await page.screenshot({ path: "../../../../test-results/new-project-desktop.png" });
  await screen.getByRole("button", { name: "创建并添加" }).click();
  await expect.element(screen.getByRole("region", { name: "通知" }).getByText(/同名文件夹已存在/u)).toBeVisible();
  expect(onAdd).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "添加已有文件夹" }).click();
  expect(client.createProjectDirectory).toHaveBeenCalledOnce();
  expect(onAdd).toHaveBeenCalledExactlyOnceWith(["/work/demo"]);
  expect(onClose).toHaveBeenCalledOnce();
});

it("重新关联只能确认一个新文件夹", async () => {
  await i18n.changeLanguage("zh-CN");
  const client = {
    listProjectDirectories: vi.fn(async () => ({
      path: "/work", parentPath: "/", roots: [],
      entries: ["first", "second"].map((name) => ({ name, path: `/work/${name}` })),
    })),
  };
  const onAdd = vi.fn();
  await using screen = await render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <ProjectDirectoryPickerDialog
          mode="relink" hostLabel="原项目" client={client}
          isAdding={false} onAdd={onAdd} onClose={vi.fn()}
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await expect.element(screen.getByRole("dialog", { name: "重新关联项目文件夹" })).toBeVisible();
  const confirm = screen.getByRole("button", { name: "关联此文件夹" });
  await expect.element(confirm).toBeDisabled();
  await screen.getByRole("radio", { name: /first/ }).click();
  await screen.getByRole("radio", { name: /second/ }).click();
  await confirm.click();
  expect(onAdd).toHaveBeenCalledExactlyOnceWith(["/work/second"]);
});
