import {
  taskSnapshotRoute,
  expect,
  taskSnapshot,
  taskSnapshotResponse,
  test,
} from "./fixtures/app-shell.js";

// 测试会读写同一个系统剪贴板，同一浏览器的这些用例需要顺序运行。
test.describe.configure({ mode: "default" });

const originalText = "# Clipboard regression\n\n**original Markdown**\n\n  keep whitespace\n";

test("pastes copied user text, image and file into another task @cross-browser", async ({
  page,
}) => {
  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/o9sAAAAASUVORK5CYII=",
    "base64",
  );
  const file = Buffer.from("attachment body");
  const attachments = [
    {
      id: "history-image",
      kind: "image",
      mediaType: "image/png",
      name: "diagram.png",
      size: image.length,
    },
    {
      id: "history-file",
      kind: "file",
      mediaType: "text/plain",
      name: "notes.txt",
      size: file.length,
    },
  ];
  for (const [index, attachment] of attachments.entries()) {
    await page.route(`**/tasks/task-1/attachments/${attachment.id}`, (route) =>
      route.fulfill({ contentType: attachment.mediaType, body: index === 0 ? image : file }),
    );
  }
  await page.route(taskSnapshotRoute("task-1"), (route) =>
    route.fulfill({
      json: {
        ...taskSnapshotResponse,
        snapshot: {
          ...taskSnapshot,
          turns: [
            {
              ...taskSnapshot.turns[0],
              items: [
                {
                  attachments,
                  id: "clipboard-user",
                  role: "user",
                  text: originalText,
                  type: "message",
                },
              ],
            },
          ],
        },
      },
    }),
  );
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "复制消息", exact: true }).click();
  await expect(page.getByRole("button", { name: "已复制", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "优化输入框交互" }).click();
  const input = page.getByRole("textbox", { name: "任务输入" });
  await input.click();
  await page.keyboard.press("ControlOrMeta+v");
  await expect(input).toHaveValue(originalText);
  await expect(input).toHaveAttribute("data-serialized-value", originalText);
  const composer = page.locator("[data-prompt-input]");
  await expect(composer.getByRole("button", { name: "查看图片 diagram.png" })).toBeVisible();
  await composer.getByRole("button", { name: "打开附件 notes.txt" }).click();
  await expect(page.getByRole("dialog").getByText(file.toString())).toBeVisible();
});

for (const clipboardMode of ["available", "unavailable"]) {
  test(`copies the native Agent session ID when Clipboard API is ${clipboardMode} @cross-browser`, async ({
    page,
    browserName,
  }) => {
    if (clipboardMode === "unavailable") {
      await page.addInitScript(() =>
        Object.defineProperty(navigator, "clipboard", { value: undefined }),
      );
    }
    const sessionId = `native-session-${browserName}-${clipboardMode}`;
    await page.route("**/v1/projects/codexly/tasks/input-design/session-id", (route) =>
      route.fulfill({ json: { sessionId } }),
    );
    await page.goto("/p/codexly/t/task-1");
    await page.getByRole("link", { name: "优化输入框交互" }).hover();
    await page.getByRole("button", { name: "打开 优化输入框交互 的操作菜单" }).click();
    await page.getByRole("menuitem", { name: "复制 Agent 会话 ID" }).click();
    // 用真实粘贴事件验证剪贴板，避免 Firefox / WebKit 的读权限弹窗。
    const input = page.getByRole("textbox", { name: "任务输入" });
    await expect
      .poll(async () => {
        await input.fill("");
        await page.keyboard.press("ControlOrMeta+v");
        return input.textContent();
      })
      .toBe(sessionId);
  });
}

for (const mode of ["unavailable", "denied"] as const) {
  test(`copies original messages when Clipboard API is ${mode} @cross-browser`, async ({
    page,
    browserName,
  }) => {
    await page.addInitScript((mode) => {
      const nativeClipboard = navigator.clipboard;
      // oxlint-disable-next-line typescript/no-deprecated -- 保留真实降级接口，验证复制而非模拟成功。
      const execCommand = document.execCommand.bind(document);
      // 保留读取接口用于验证真实剪贴板，只模拟写入 API 的部署限制。
      Object.defineProperty(window, "__readClipboard", {
        value: () => nativeClipboard.readText(),
      });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value:
          mode === "unavailable"
            ? undefined
            : {
                writeText: () =>
                  Promise.reject(new DOMException("Permission denied", "NotAllowedError")),
              },
      });
      // oxlint-disable-next-line typescript/no-deprecated -- 记录真实降级复制结果。
      document.execCommand = (command, ...args) => {
        const text =
          document.activeElement instanceof HTMLTextAreaElement
            ? document.activeElement.value
            : null;
        // oxlint-disable-next-line typescript/no-deprecated -- 调用保留的浏览器接口。
        const success = execCommand(command, ...args);
        if (command === "copy" && success)
          Object.defineProperty(window, "__copiedText", { configurable: true, value: text });
        return success;
      };
    }, mode);
    await page.route(taskSnapshotRoute("task-1"), (route) =>
      route.fulfill({
        contentType: "application/json",
        json: {
          ...taskSnapshotResponse,
          snapshot: {
            ...taskSnapshot,
            turns: [
              {
                ...taskSnapshot.turns[0],
                items: [
                  {
                    id: "clipboard-message",
                    role: "assistant",
                    text: originalText,
                    type: "message",
                  },
                ],
              },
            ],
          },
        },
      }),
    );
    await page.goto("/p/codexly/t/task-1");
    const copy = page.getByRole("button", { name: "复制消息", exact: true }).last();
    await expect(copy).toBeVisible();
    await copy.hover();
    await copy.click();
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { __copiedText?: string }).__copiedText),
      )
      .toBe(originalText);
    await expect(page.locator('[data-toast][data-type="error"]')).toHaveCount(0);
    if (browserName === "chromium") {
      // Windows 系统剪贴板将换行转换为 CRLF；原始复制文本已在上方严格校验。
      const readClipboard = async () =>
        (
          await page.evaluate(() =>
            (window as unknown as { __readClipboard: () => Promise<string> }).__readClipboard(),
          )
        ).replace(/\r\n/gu, "\n");
      await expect.poll(readClipboard).toBe(originalText);
    }
    await expect(page.locator('textarea[aria-hidden="true"]')).toHaveCount(0);
  });
}

test("copies messages on mobile without Clipboard API", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "clipboard", { value: undefined }),
  );
  await page.goto("/p/codexly/t/task-1");
  await page.getByRole("button", { name: "复制消息", exact: true }).last().click();
  await expect(page.locator('[data-toast][data-type="error"]')).toHaveCount(0);
  await expect(page.locator('textarea[aria-hidden="true"]')).toHaveCount(0);
});
