import {
  expect,
  taskSnapshot,
  taskSnapshotResponse,
  taskSnapshotRoute,
  test,
} from "./fixtures/app-shell.js";

const name = "architecture-design.md";
const path = `docs/${name}`;

test.beforeEach(async ({ page }) => {
  const [turn] = taskSnapshot.turns;
  if (turn === undefined) throw new Error("Expected a completed turn fixture");
  await page.route(taskSnapshotRoute("task-1"), async (route) => {
    await route.fulfill({
      json: {
        ...taskSnapshotResponse,
        snapshot: {
          ...taskSnapshot,
          turns: [
            {
              ...turn,
              status: "completed",
              items: [
                {
                  id: "file-preview",
                  role: "assistant",
                  text: `更新了 [${name}](${path}:23)`,
                  type: "message",
                },
              ],
            },
          ],
        },
      },
    });
  });
});

test("opens a file panel from the completed chat preview @cross-browser", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 780 });
  const reads: string[] = [];
  await page.route("**/v1/projects/codexly/files/source?*", async (route) => {
    reads.push(new URL(route.request().url()).searchParams.get("path") ?? "");
    await route.fulfill({
      json: {
        content: Array.from({ length: 50 }, (_, index) => `Line ${String(index + 1)}`).join("\n"),
        path,
        nextCursor: null,
      },
    });
  });
  await page.goto("/p/codexly/t/task-1");
  const file = page.getByRole("button", { name: /architecture-design\.md/u });
  await expect(file).toBeVisible();
  expect(reads).toEqual([]);
  await file.hover();
  const preview = page.getByRole("region", { name, exact: true });
  await expect(preview.locator('[data-code-line="23"][data-highlighted="true"]')).toContainText(
    "Line 23",
  );
  expect(reads).toEqual([path]);
  const bounds = await preview.boundingBox();
  if (bounds === null) throw new Error("Expected preview bounds");
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(820);
  await preview.getByRole("button", { name: "在文件面板打开" }).click();
  await expect(preview).not.toBeVisible();
  await expect(page.locator("[data-document-workspace]").getByRole("tab", { name })).toBeVisible();
});

test("uses the same missing-file guidance in preview and file panel @cross-browser", async ({
  page,
}) => {
  await page.route("**/v1/projects/codexly/files/source?*", async (route) => {
    await route.fulfill({
      status: 404,
      json: {
        code: "PROJECT_FILE_NOT_FOUND",
        message: "Project file was not found",
        retryable: false,
      },
    });
  });
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: /architecture-design\.md/u }).hover();
  const preview = page.getByRole("region", { name, exact: true });
  const message =
    "找不到此文件。请检查文件路径，确认文件已保存到运行 Codexly 的电脑上，且未被移动或改名。";
  await expect(preview.getByRole("alert")).toHaveText(message);
  await preview.getByRole("button", { name: "在文件面板打开" }).click();
  const panel = page
    .locator("[data-document-workspace]")
    .getByRole("region", { name: path, exact: true });
  await expect(panel.getByRole("alert")).toHaveText(message);
});

test.describe("touch file references", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 780 } });

  test("opens the file directly on touch", async ({ page }) => {
    const reads: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith("/files/source")) reads.push(request.url());
    });
    await page.goto("/p/codexly/t/task-1");
    const file = page.getByRole("button", { name: /architecture-design\.md/u });
    await file.focus();
    await expect(file).not.toHaveAttribute("aria-expanded");
    expect(reads).toEqual([]);
    await file.tap();
    await expect(
      page.locator("[data-document-workspace]").getByRole("tab", { name }),
    ).toBeVisible();
    await expect(page.getByRole("region", { name, exact: true })).not.toBeVisible();
  });
});
