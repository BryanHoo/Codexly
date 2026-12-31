import { selectComposerSetting } from "./fixtures/composer-settings.js";
import {
  chooseBrowserAttachment,
  chooseHostAttachment,
  expect,
  test,
} from "./fixtures/app-shell.js";

test.describe.configure({ mode: "serial" });

test("keeps pasted images in attachments instead of the text editor @cross-browser", async ({
  page,
}) => {
  await page.goto("/p/codexly/t/task-1");

  const prompt = page.getByRole("textbox", { name: "任务输入" });
  const pasteWasCanceled = await prompt.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(
      new File([new Uint8Array([137, 80, 78, 71])], "pasted.png", { type: "image/png" }),
    );
    const event = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData,
    });
    if (event.clipboardData !== clipboardData) {
      // Firefox 忽略 ClipboardEventInit.clipboardData，测试需显式提供真实事件字段。
      Object.defineProperty(event, "clipboardData", { value: clipboardData });
    }

    return !element.dispatchEvent(event) && event.defaultPrevented;
  });

  await expect(page.getByText("pasted.png", { exact: true })).toBeVisible();
  await expect(prompt.locator("img")).toHaveCount(0);
  expect(pasteWasCanceled).toBe(true);
});

test("keeps consecutive UTF-8 pastes when their combined size needs a file link", async ({
  page,
}) => {
  await page.goto("/p/codexly/t/task-1");
  const prompt = page.getByRole("textbox", { name: "任务输入" });
  for (const char of ["中", "文"]) {
    await prompt.evaluate((element, value) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", value.repeat(180_000));
      const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: clipboardData });
      element.dispatchEvent(event);
    }, char);
  }
  await expect(page.getByText("Pasted text.txt", { exact: true })).toBeVisible();
  await expect(page.getByText("粘贴内容（作为文件发送）.txt", { exact: true })).toBeVisible();
  await expect(prompt).toHaveAttribute("data-serialized-value", "");
  const uploads = new Map<string, string>();
  await page.route("**/v1/projects/codexly/attachments/*", async (route) => {
    const kind = route.request().url().endsWith("/text") ? "text" : "file";
    uploads.set(kind, route.request().postData() ?? "");
    await route.fulfill({
      status: 201,
      json: {
        attachment: {
          id: "paste-" + kind,
          name: kind + ".txt",
          mediaType: "text/plain",
          size: 540000,
          kind,
        },
      },
    });
  });
  const submitted = page.waitForRequest("**/v1/projects/codexly/submissions");
  await page.getByRole("button", { exact: true, name: "提交" }).click();
  expect((await submitted).postDataJSON()).toMatchObject({
    input: { attachments: [{ id: "paste-text" }, { id: "paste-file" }] },
  });
  expect(uploads.get("text")?.includes("中".repeat(180_000))).toBe(true);
  expect(uploads.get("file")?.includes("文".repeat(180_000))).toBe(true);
});

test("converts large pasted text into a submitted file attachment", async ({ page }) => {
  let uploadRequest:
    { contentType: string | undefined; postData: string | null; url: string } | undefined;
  let turnBody: unknown;
  await page.route("**/v1/projects/codexly/attachments/*", async (route) => {
    const request = route.request();
    uploadRequest = {
      contentType: request.headers()["content-type"],
      postData: request.postData(),
      url: request.url(),
    };
    await route.fulfill({
      contentType: "application/json",
      json: {
        attachment: {
          id: "attachment-pasted-text",
          kind: "text",
          mediaType: "text/plain",
          name: "Pasted text.txt",
          size: 1_001,
        },
      },
      status: 201,
    });
  });
  await page.route("**/v1/projects/codexly/submissions", async (route) => {
    turnBody = route.request().postDataJSON();
    await route.fulfill({
      contentType: "application/json",
      json: {
        checkpoint: { sequence: 0, sessionId: "e2e-session" },
        taskId: "task-1",
        turn: {
          completedAt: null,
          error: null,
          id: "turn-pasted-text",
          items: [],
          startedAt: "2026-08-01T00:00:00.000Z",
          status: "running",
        },
      },
      status: 201,
    });
  });
  await page.goto("/p/codexly/t/task-1");

  const prompt = page.getByRole("textbox", { name: "任务输入" });
  const pasteResult = await prompt.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "x".repeat(1_001));
    const event = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData,
    });

    const dispatchResult = element.dispatchEvent(event);
    return {
      clipboardTextLength: clipboardData.getData("text/plain").length,
      pasteWasCanceled: !dispatchResult && event.defaultPrevented,
    };
  });

  expect(pasteResult).toEqual({ clipboardTextLength: 1_001, pasteWasCanceled: true });
  await expect(prompt).toHaveAttribute("data-serialized-value", "");
  await expect(page.getByText("Pasted text.txt", { exact: true })).toBeVisible();

  await page.getByRole("button", { exact: true, name: "提交" }).click();
  const submittedAttachment = page.locator('[data-message-attachment="text"]');
  await expect(submittedAttachment).toBeVisible();
  await expect(submittedAttachment).toContainText("Pasted text.txt");
  await expect(submittedAttachment).toContainText("1001 B");
  await expect(submittedAttachment.locator("img")).toHaveCount(0);

  expect(uploadRequest?.url).toMatch(/\/attachments\/text$/u);
  expect(uploadRequest?.contentType).toMatch(/^multipart\/form-data; boundary=/u);
  expect(uploadRequest?.postData).toContain('name="attachment"; filename="Pasted text.txt"');
  expect(turnBody).toMatchObject({
    input: {
      attachments: [{ id: "attachment-pasted-text" }],
      text: "",
      type: "prompt",
    },
  });
});

test("uploads images and files selected from the browser device in LAN mode @cross-browser", async ({
  page,
}) => {
  const uploadRequests: {
    contentType: string | undefined;
    postData: string | null;
    url: string;
  }[] = [];
  let turnBody: unknown;
  await page.route("**/v1/projects/codexly/attachments/*", async (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      const image = request.url().endsWith("attachment-browser-image");
      await route.fulfill({
        body: image ? Buffer.from("png-data") : Buffer.from("pdf-data"),
        contentType: image ? "image/png" : "application/pdf",
      });
      return;
    }
    uploadRequests.push({
      contentType: request.headers()["content-type"],
      postData: request.postData(),
      url: request.url(),
    });
    const image = request.url().endsWith("/image");
    await route.fulfill({
      contentType: "application/json",
      json: {
        attachment: {
          id: image ? "attachment-browser-image" : "attachment-browser-file",
          kind: image ? "image" : "file",
          mediaType: image ? "image/png" : "application/pdf",
          name: image ? "visitor.png" : "visitor.pdf",
          size: 8,
        },
      },
      status: 201,
    });
  });
  await page.route("**/v1/projects/codexly/submissions", async (route) => {
    turnBody = route.request().postDataJSON();
    await route.fulfill({
      contentType: "application/json",
      json: {
        checkpoint: { sequence: 0, sessionId: "e2e-session" },
        taskId: "task-1",
        turn: {
          completedAt: null,
          error: null,
          id: "turn-browser-file",
          items: [],
          startedAt: "2026-09-08T00:00:00.000Z",
          status: "running",
        },
      },
      status: 201,
    });
  });
  await page.route("**/v1/projects/codexly/tasks/task-1/attachments/*", async (route) => {
    const image = route.request().url().endsWith("attachment-browser-image");
    await route.fulfill({
      body: image ? Buffer.from("png-data") : Buffer.from("pdf-data"),
      contentType: image ? "image/png" : "application/pdf",
    });
  });
  await page.route("**/v1/access", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      json: { authenticated: true, mode: "lan", version: 1 },
    });
  });
  await page.goto("/p/codexly/t/task-1");

  await chooseBrowserAttachment(page, "image", {
    buffer: Buffer.from("png-data"),
    mimeType: "image/png",
    name: "visitor.png",
  });
  await chooseBrowserAttachment(page, "file", {
    buffer: Buffer.from("pdf-data"),
    mimeType: "application/pdf",
    name: "visitor.pdf",
  });
  await expect(page.getByText("visitor.png", { exact: true })).toBeVisible();
  await expect(page.getByText("visitor.pdf", { exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "任务输入" }).fill("检查访问设备附件");
  await page.getByRole("button", { exact: true, name: "提交" }).click();

  await expect.poll(() => uploadRequests).toHaveLength(2);
  expect(uploadRequests.map((request) => request.url)).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/\/attachments\/image$/u),
      expect.stringMatching(/\/attachments\/file$/u),
    ]),
  );
  expect(
    uploadRequests.every(
      (request) => request.contentType?.startsWith("multipart/form-data; boundary=") === true,
    ),
  ).toBe(true);
  expect(uploadRequests.map((request) => request.postData).join("\n")).toContain(
    'name="attachment"; filename="visitor.png"',
  );
  expect(uploadRequests.map((request) => request.postData).join("\n")).toContain(
    'name="attachment"; filename="visitor.pdf"',
  );
  await expect
    .poll(() => turnBody)
    .toMatchObject({
      input: {
        attachments: [{ id: "attachment-browser-image" }, { id: "attachment-browser-file" }],
        text: "检查访问设备附件",
        type: "prompt",
      },
    });

  const imageAttachment = page.getByRole("button", { name: "查看图片 visitor.png" });
  await imageAttachment.click({ button: "right" });
  const imageMenu = page.getByRole("menu", { name: "visitor.png 的操作" });
  const [imageDownload] = await Promise.all([
    page.waitForEvent("download"),
    imageMenu.getByRole("menuitem", { name: "下载文件" }).click(),
  ]);
  expect(imageDownload.suggestedFilename()).toBe("visitor.png");

  const fileAttachment = page.getByRole("button", { exact: true, name: "visitor.pdf" });
  await fileAttachment.click({ button: "right" });
  const fileMenu = page.getByRole("menu", { name: "visitor.pdf 的操作" });
  const [fileDownload] = await Promise.all([
    page.waitForEvent("download"),
    fileMenu.getByRole("menuitem", { name: "下载文件" }).click(),
  ]);
  expect(fileDownload.suggestedFilename()).toBe("visitor.pdf");
});

test("submits host attachments, approval policy, model, and reasoning effort through the real client contract", async ({
  page,
}) => {
  let importRequest: { body: unknown; url: string } | undefined;
  let turnBody: unknown;
  const previewRequests: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "GET" &&
      request.url().endsWith("/v1/projects/codexly/attachments/attachment-1")
    ) {
      previewRequests.push(request.url());
    }
  });
  await page.route("**/v1/projects/codexly/attachments/image/host", async (route) => {
    const request = route.request();
    importRequest = {
      body: request.postDataJSON(),
      url: request.url(),
    };
    await route.fulfill({
      contentType: "application/json",
      json: {
        attachment: {
          id: "attachment-1",
          kind: "image",
          mediaType: "image/png",
          name: "screen.png",
          size: 68,
        },
      },
      status: 201,
    });
  });
  await page.route("**/v1/projects/codexly/submissions", async (route) => {
    turnBody = route.request().postDataJSON();
    await route.fulfill({
      contentType: "application/json",
      json: {
        checkpoint: { sequence: 0, sessionId: "e2e-session" },
        taskId: "task-1",
        turn: {
          completedAt: null,
          error: null,
          id: "turn-attachment",
          items: [],
          startedAt: "2026-07-24T00:00:00.000Z",
          status: "running",
        },
      },
      status: 201,
    });
  });
  await page.route("**/v1/access", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      json: { authenticated: true, mode: "lan", version: 1 },
    });
  });
  await page.goto("/p/codexly/t/task-1");

  const modelSelector = page.getByRole("button", { name: /^选择模型：/u });
  const reasoningSelector = page.getByRole("button", { name: /^选择思考量：/u });
  await expect(modelSelector).toHaveAccessibleName("选择模型：GPT-5.6 Sol");
  await expect(reasoningSelector).toHaveAccessibleName("选择思考量：high");
  await modelSelector.click();
  const modelMenu = page.getByRole("menu", { name: "选择模型" });
  await expect(modelMenu.getByRole("menuitemradio")).toHaveCount(2);
  await expect(modelMenu).not.toContainText("适合复杂编码任务");
  expect((await modelMenu.boundingBox())?.width).toBeLessThanOrEqual(160);
  await modelMenu.getByRole("menuitemradio", { name: /GPT-5\.6 Terra/u }).click();
  await expect(modelSelector).toHaveAccessibleName("选择模型：GPT-5.6 Terra");
  await expect(reasoningSelector).toHaveAccessibleName("选择思考量：medium");

  await reasoningSelector.click();
  const reasoningMenu = page.getByRole("menu", { name: "选择思考量" });
  await expect(reasoningMenu.getByRole("menuitemradio")).toHaveCount(2);
  await expect(reasoningMenu.getByRole("menuitemradio")).toHaveText(["low", "medium"]);
  expect((await reasoningMenu.boundingBox())?.width).toBeLessThanOrEqual(112);
  await reasoningMenu.getByRole("menuitemradio", { name: "low", exact: true }).click();
  await expect(reasoningSelector).toHaveAccessibleName("选择思考量：low");
  const approvalSelect = page.getByRole("button", { name: "批准模式" });
  const sandboxSelect = page.getByRole("button", { name: "沙盒模式" });
  await expect(
    approvalSelect.locator("xpath=..").locator("xpath=following-sibling::*[1]"),
  ).toHaveAttribute("data-composer-option", "sandbox");
  await selectComposerSetting(approvalSelect, "auto-review");
  await selectComposerSetting(sandboxSelect, "danger-full-access");
  await chooseHostAttachment(page, "image", "screen.png");
  await expect(page.getByText("screen.png", { exact: true })).toBeVisible();
  await expect.poll(() => previewRequests).toHaveLength(1);
  const prompt = page.getByRole("textbox", { name: "任务输入" });
  const commandMenu = page.getByRole("listbox", { name: "输入命令" });
  await prompt.fill("/plan");
  await expect(commandMenu.getByRole("option", { name: /计划/u })).toBeVisible();
  await prompt.press("Enter");
  const planModeTag = page.getByRole("button", { name: "取消计划模式" });
  await expect(planModeTag).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator('[data-composer-option="sandbox"]')
        .evaluate((element) =>
          Boolean(element.nextElementSibling?.querySelector("[data-plan-mode]")),
        ),
    )
    .toBe(true);
  await planModeTag.hover();
  await expect(planModeTag.locator("svg").last()).toHaveCSS("opacity", "1");
  await planModeTag.click();
  await expect(planModeTag).toHaveCount(0);
  await prompt.fill("/plan");
  await prompt.press("Enter");
  await expect(page.getByRole("button", { name: "取消计划模式" })).toBeVisible();
  await prompt.fill("/security");
  await expect(commandMenu.getByRole("option", { name: /Security review/u })).toBeVisible();
  await prompt.press("Enter");
  await expect(prompt).toHaveValue("$review-security");
  await prompt.focus();
  await prompt.press("End");
  await page.keyboard.type(" /documentation");
  await expect(commandMenu.getByRole("option", { name: /Documentation writer/u })).toBeVisible();
  await prompt.press("Enter");
  await expect(prompt).toHaveValue("$review-security $documentation-writer");
  await prompt.focus();
  await prompt.press("End");
  await page.keyboard.type(" 按截图完成改造");
  await page.getByRole("button", { exact: true, name: "提交" }).click();

  await expect(prompt).toHaveAttribute("data-serialized-value", "");
  await expect(prompt.locator("[data-prompt-skill-id]")).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "消息编辑器" }).getByText("screen.png", { exact: true }),
  ).toHaveCount(0);
  await expect(page.locator('[data-message-skill="documentation-writer"]')).toBeVisible();
  expect(importRequest?.url).toMatch(/\/attachments\/image\/host$/u);
  expect(importRequest?.body).toEqual({ path: "/Users/bryan/Attachments/screen.png" });
  expect(turnBody).toEqual({
    type: "prompt",
    taskId: "task-1",
    input: {
      attachments: [{ id: "attachment-1" }],
      skills: [
        { id: "skill-security", name: "review-security" },
        { id: "skill-docs", name: "documentation-writer" },
      ],
      text: "$review-security $documentation-writer 按截图完成改造",
      type: "prompt",
    },
    options: {
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      collaborationMode: "plan",
      model: "gpt-5.6-terra",
      reasoningEffort: "low",
      sandboxMode: "danger-full-access",
    },
  });
});
