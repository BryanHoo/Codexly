import { expect, test } from "./fixtures/app-shell.js";

test("Rust 入口并发重试只创建一个任务，快照沿用事件会话", async ({ request }) => {
  const data = {
    type: "acp-prompt",
    engine: "codex",
    initialConfig: null,
    input: { type: "prompt", text: "hello", attachments: [], skills: [] },
  };
  const headers = { "idempotency-key": crypto.randomUUID() };
  const send = () => request.post("/v1/projects/codexly/submissions", { headers, data });
  const [a, b] = await Promise.all([send(), send()]);
  expect(a.status(), await a.text()).toBe(201);
  expect(b.status(), await b.text()).toBe(201);
  const result = (await a.json()) as {
    taskId: string;
    turn: { id: string };
    checkpoint: { sessionId: string };
  };
  expect(result.turn.id).toBeTruthy();
  expect(await b.json()).toEqual(result);
  const snapshot = await request.get("/v1/projects/codexly/tasks/" + result.taskId);
  expect(snapshot.ok(), await snapshot.text()).toBe(true);
  expect(await snapshot.json()).toMatchObject({
    snapshot: { id: result.taskId },
    checkpoint: { sessionId: result.checkpoint.sessionId },
  });
});

test("临时任务只允许在临时作用域中管理，变更结果包含 Web 侧栏数据", async ({ request }) => {
  const write = async (url: string, data: object, method = "POST") => {
    const res = await request.fetch(url, {
      data,
      method,
      headers: { "idempotency-key": crypto.randomUUID() },
    });
    expect(res.ok(), await res.text()).toBe(true);
    return (await res.json()) as Record<string, unknown>;
  };
  const result = await write("/v1/temporary/submissions", {
    type: "acp-prompt",
    engine: "codex",
    initialConfig: null,
    input: { type: "prompt", text: "temporary", attachments: [], skills: [] },
  });
  const id = String(result["taskId"]);
  const url = "/v1/temporary/tasks/" + id;
  expect((await request.get("/v1/projects/codexly/tasks/" + id)).status()).toBe(404);
  expect((await request.get("/v1/projects/temporary/tasks/" + id)).status()).toBe(404);
  // 提交响应只表示受理，等待真实的回合完成事件落库后才能归档。
  await expect
    .poll(async (): Promise<unknown> => (await request.get(url)).json())
    .toMatchObject({
      snapshot: { turns: [{ status: "completed" }] },
    });
  const snapshot = (await (await request.get(url)).json()) as {
    snapshot: { turns: { id: string }[] };
  };
  const steer = await request.post(
    url + "/turns/" + String(snapshot.snapshot.turns[0]?.id) + "/steer",
    {
      headers: { "idempotency-key": crypto.randomUUID() },
      data: {
        taskId: id,
        input: { type: "prompt", text: "cannot steer completed turn", skills: [], attachments: [] },
      },
    },
  );
  expect(steer.status()).toBe(409);
  expect(await steer.json()).toMatchObject({ code: "TURN_NOT_RUNNING" });
  const activity = (await (await request.get("/v1/tasks/activity")).json()) as {
    data: { taskId: string; version: number; status: string }[];
  };
  const completed = activity.data.find((item) => item.taskId === id);
  expect(completed?.status).toBe("completed");
  const ack = (version: number) =>
    write("/v1/tasks/activity/acknowledge", { projectId: "temporary", taskId: id, version });
  const version = completed?.version ?? 0;
  expect(await ack(version + 1)).toEqual({ acknowledged: false });
  expect(await ack(version)).toEqual({ acknowledged: true });
  expect(await ack(version)).toEqual({ acknowledged: false });
  expect((await request.get(url + "/acp/session")).status()).toBe(200);
  const forged = await request.post(url + "/pending-requests/no/resolve", {
    headers: { "idempotency-key": crypto.randomUUID() },
    data: { projectId: "codexly", taskId: id },
  });
  expect(forged.status()).toBe(409);
  expect(await forged.json()).toMatchObject({ code: "PENDING_REQUEST_MISMATCH" });
  expect(await write(url + "/rename", { title: " 新标题 " })).toMatchObject({
    task: { id, title: "新标题", projectId: "temporary" },
    taskCatalog: { data: [{ id, title: "新标题" }] },
  });
  expect(await write(url + "/pin", { pinned: true }, "PUT")).toMatchObject({
    task: { id, pinned: true },
    pinnedTasks: { data: [{ id }] },
  });
  expect(await write(url + "/archive", {})).toMatchObject({
    status: "archived",
    taskId: id,
    tasks: { data: [] },
  });
  expect(await (await request.get(url + "/navigation")).json()).toEqual({ task: null });
  const archived = "/v1/temporary/tasks/archived";
  expect(
    (
      await request.delete(archived, {
        data: { unknown: true },
        headers: { "idempotency-key": crypto.randomUUID() },
      })
    ).status(),
  ).toBe(400);
  expect(await write(archived, { updatedBefore: "1970-01-01T00:00:00Z" }, "DELETE")).toEqual({
    deletedCount: 0,
    failedCount: 0,
  });
  expect(await write(url + "/unarchive", {})).toMatchObject({
    task: { id },
    tasks: { data: [{ id }] },
  });
  expect(await write(url, {}, "DELETE")).toMatchObject({
    status: "deleted",
    taskId: id,
    tasks: { data: [] },
  });
  expect((await request.get(url)).status()).toBe(404);
  const empty = await write("/v1/temporary/tasks", { engine: "codex" });
  const created = empty["task"] as { id: string };
  await write("/v1/temporary/tasks/" + created.id + "/archive", {});
  expect(await write(archived, {}, "DELETE")).toEqual({ deletedCount: 1, failedCount: 0 });
  expect((await request.get("/v1/temporary/tasks/" + created.id)).status()).toBe(404);
});

test("ACP 默认配置走同一宿主，拒绝覆盖路由中的引擎", async ({ request }) => {
  const path = "/v1/acp/agents/codex/defaults";
  const models = await request.get("/v1/models");
  expect(await models.json()).toMatchObject({
    data: [{ id: "gpt-5.6-sol", isDefault: true }],
    nextCursor: null,
  });
  const update = async (data: object) =>
    request.put(path, { headers: { "idempotency-key": crypto.randomUUID() }, data });
  expect((await update({ engine: "unsupported", values: {} })).status()).toBe(400);
  const response = await update({ values: {} });
  expect(response.ok(), await response.text()).toBe(true);
  const read = await request.get(path);
  expect(read.status()).toBe(200);
  expect(await read.json()).toEqual(await response.json());
  const invalid = await request.post("/v1/acp/registry/install", {
    headers: { "idempotency-key": crypto.randomUUID() },
    data: { engine: "../bad" },
  });
  expect(invalid.status()).toBe(400);
});

test("单个 Agent 失败时 Rust 仍然响应 HTTP", async ({ request }) => {
  const failure = await request.post("/v1/projects/codexly/tasks/task-realtime/acp/rewind", {
    data: { expectedTurnId: "nonexistent-turn" },
    headers: { "idempotency-key": crypto.randomUUID() },
  });
  expect(failure.status()).toBe(502);
  expect(await (await request.get("/v1/health")).json()).toEqual({ status: "ok", version: 1 });
});

test("任务运行时入队的消息由共享队列保留，重复添加不会产生两条", async ({ request }) => {
  const write = async (url: string, data: object) => {
    const response = await request.post(url, {
      data,
      headers: { "idempotency-key": crypto.randomUUID() },
    });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()) as Record<string, unknown>;
  };
  const prompt = (text: string) => ({ type: "prompt", text, skills: [], attachments: [] });
  const base = "/v1/projects/codexly";
  const created = await write(base + "/submissions", {
    type: "acp-prompt",
    engine: "codex",
    initialConfig: null,
    input: prompt("等待中断"),
  });
  const task = String(created["taskId"]);
  const turn = created["turn"] as { id: string };
  const url = base + "/tasks/" + task;
  const file = await request.post(base + "/attachments/text", {
    headers: { "idempotency-key": crypto.randomUUID() },
    multipart: {
      attachment: { name: "queued.txt", mimeType: "text/plain", buffer: Buffer.from("队列正文") },
    },
  });
  const { attachment } = (await file.json()) as { attachment: { id: string } };
  const queued = {
    input: { ...prompt("第二条"), attachments: [{ id: attachment.id }] },
    clientUserMessageId: crypto.randomUUID(),
  };
  const accepted = await write(url + "/queue", queued);
  expect(await write(url + "/queue", queued)).toEqual(accepted);
  const changed = await request.post(url + "/queue", {
    data: { ...queued, input: { ...queued.input, text: "同一消息键但正文不同" } },
    headers: { "idempotency-key": crypto.randomUUID() },
  });
  expect(changed.status()).toBe(409);
  expect(await changed.json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  const reused = await request.post(url + "/queue", {
    data: { ...queued, clientUserMessageId: crypto.randomUUID() },
    headers: { "idempotency-key": crypto.randomUUID() },
  });
  expect(reused.status()).toBe(404);
  expect(await reused.json()).toMatchObject({ code: "ATTACHMENT_NOT_FOUND" });
  expect(await (await request.get(url + "/queue")).json()).toMatchObject({
    data: [{ text: "第二条" }],
  });
  const records = (await (await request.get(url + "/queue")).json()) as {
    data: { id: string; attachments: { id: string }[] }[];
  };
  const id = records.data[0]?.attachments[0]?.id;
  if (!id) throw new Error("missing attachment");
  const edit = async (entry: string, attachmentId: string, status: string) =>
    request.put(url + "/queue/" + entry, {
      headers: { "idempotency-key": crypto.randomUUID() },
      data: { input: { ...prompt("修改后"), attachments: [{ id: attachmentId }] }, status },
    });
  const entry = records.data[0]?.id;
  if (!entry) throw new Error("missing queue item");
  for (const status of ["editing", "queued"]) {
    const result = await edit(entry, id, status);
    expect(result.status(), await result.text()).toBe(200);
    expect(await result.json()).toMatchObject({
      queuedSubmission: { text: "修改后", attachments: [{ id }], status },
    });
  }
  const next = { input: prompt("另一条"), clientUserMessageId: crypto.randomUUID() };
  const second = await write(url + "/queue", next);
  const other = (second["queuedSubmission"] as { id: string }).id;
  expect((await edit(other, id, "editing")).status()).toBe(404);
  expect(
    (
      await request.delete(url + "/queue/" + other, {
        headers: { "idempotency-key": crypto.randomUUID() },
      })
    ).ok(),
  ).toBe(true);
  // 每次 HTTP 使用不同请求键，只有持久消息键能排除跨入口的迟到重试。
  expect(await write(url + "/queue", next)).toEqual({
    queuedSubmission: second["queuedSubmission"],
    queue: { data: [expect.objectContaining({ id: entry })] },
  });
  expect(await (await request.get(url + "/navigation")).json()).toMatchObject({
    task: { snapshot: { id: task } },
  });
  expect(await (await request.get("/v1/temporary/tasks/" + task + "/navigation")).json()).toEqual({
    task: null,
  });
  expect(await (await request.post(url + "/unsubscribe", { data: {} })).json()).toEqual({
    taskId: task,
    status: "busy",
  });
  expect(await (await request.get(url + "/memory")).json()).toEqual({
    status: "unsupported",
    summary: null,
  });
  expect((await request.get(url + "/mcp-servers")).status()).toBe(502);
  const endpoint = url + "/attachments/" + id;
  const page = await request.get(endpoint, { headers: { range: "bytes=-6" } });
  expect(page.status()).toBe(206);
  expect(page.headers()["content-range"]).toBe("bytes 6-11/12");
  expect(await page.text()).toBe("正文");
  const download = await request.get(endpoint);
  expect(download.status(), await download.text()).toBe(200);
  expect(await download.text()).toBe("队列正文");
  expect((await request.get("/v1/temporary/tasks/" + task + "/attachments/" + id)).status()).toBe(
    404,
  );
  expect(
    (
      await request.post(endpoint + "/open", {
        data: {},
        headers: { "idempotency-key": crypto.randomUUID() },
      })
    ).status(),
  ).toBe(400);
  expect(
    (
      await request.put(url + "/goal", {
        data: { status: "invalid" },
        headers: { "idempotency-key": crypto.randomUUID() },
      })
    ).status(),
  ).toBe(400);
  await write(url + "/turns/" + turn.id + "/interrupt", { taskId: task });
  await expect
    .poll(async (): Promise<unknown> => (await request.get(url + "/queue")).json())
    .toEqual({ data: [] });
  expect(await write(url + "/queue", queued)).toEqual({
    queuedSubmission: accepted["queuedSubmission"],
    queue: { data: [] },
  });
  expect((await request.get(endpoint)).status()).toBe(404);
});

test("上传的文本附件只对原项目有效，重试不能覆盖已登记内容", async ({ request }) => {
  const key = crypto.randomUUID();
  const base = "/v1/projects/codexly";
  const upload = (content: string) =>
    request.post(base + "/attachments/text", {
      headers: { "idempotency-key": key },
      multipart: {
        attachment: { name: "note.txt", mimeType: "text/plain", buffer: Buffer.from(content) },
      },
    });
  // 模拟只收到部分文件就结束的 multipart 请求，失败不能占用后续重试的键。
  const truncated = await request.post(base + "/attachments/text", {
    headers: { "idempotency-key": key, "content-type": "multipart/form-data; boundary=partial" },
    data: '--partial\r\nContent-Disposition: form-data; name="attachment"; filename="note.txt"\r\n\r\nhel',
  });
  expect(truncated.status()).toBe(400);
  const response = await upload("hello");
  expect(response.status(), await response.text()).toBe(201);
  const { attachment } = (await response.json()) as { attachment: { id: string } };
  expect(attachment.id).toMatch(/^[0-9a-f]{64}$/u);
  expect(await (await upload("hello")).json()).toEqual({ attachment });
  const download = await request.get(base + "/attachments/" + attachment.id);
  expect(await download.text()).toBe("hello");
  expect((await request.get("/v1/temporary/attachments/" + attachment.id)).status()).toBe(404);
  expect((await upload("conflict")).status()).toBe(409);
  const send = (scope: string) =>
    request.post(scope + "/submissions", {
      headers: { "idempotency-key": crypto.randomUUID() },
      data: {
        type: "acp-prompt",
        engine: "codex",
        initialConfig: null,
        input: { type: "prompt", text: "", skills: [], attachments: [{ id: attachment.id }] },
      },
    });
  expect((await send("/v1/temporary")).status()).toBe(404);
  const accepted = await send(base);
  expect(accepted.status(), await accepted.text()).toBe(201);
});

test("旧设置读写沿用 ACP 模型和任务归属，拒绝无效写入", async ({ request }) => {
  const project = "/v1/projects/codexly";
  const put = (url: string, data: unknown) =>
    request.put(url, { headers: { "idempotency-key": crypto.randomUUID() }, data });
  const global = await request.get("/v1/settings");
  expect(global.status(), await global.text()).toBe(200);
  const { settings } = (await global.json()) as { settings: Record<string, unknown> };
  expect(settings).toMatchObject({ model: "gpt-5.6-sol", modelContextWindow: null });
  expect((await put("/v1/settings", { ...settings, modelContextWindow: "1" })).status()).toBe(400);
  const saved = await put("/v1/settings", { ...settings, commitMessagePrompt: "提交说明" });
  expect(saved.status(), await saved.text()).toBe(200);
  expect(await saved.json()).toMatchObject({ settings: { commitMessagePrompt: "提交说明" } });
  const defaults = await request.get(project + "/defaults");
  const {
    settings: { fastMode, ...task },
  } = (await defaults.json()) as { settings: { fastMode: boolean; model: string } };
  const create = await request.post(project + "/tasks", {
    headers: { "idempotency-key": crypto.randomUUID() },
    data: { engine: "codex" },
  });
  expect(create.status(), await create.text()).toBeLessThan(300);
  const {
    task: { id: taskId },
  } = (await create.json()) as { task: { id: string } };
  const url = project + "/tasks/" + taskId;
  const result = await put(url + "/settings-and-defaults", { settings: task, fastMode: !fastMode });
  expect(result.status(), await result.text()).toBe(200);
  expect(await (await request.get(url + "/settings")).json()).toEqual({ settings: task });
  expect(
    (
      await put(url + "/settings-and-defaults", {
        settings: { ...task, model: "missing" },
        fastMode,
      })
    ).status(),
  ).toBe(400);
  expect(await (await request.get(project + "/defaults")).json()).toEqual({
    settings: { ...task, fastMode: !fastMode },
  });
  expect((await request.get("/v1/projects/missing/tasks/" + taskId + "/settings")).status()).toBe(
    404,
  );
  const key = crypto.randomUUID();
  const send = (options: object, path = "/turns", token: string = key) =>
    request.post(url + path, {
      headers: { "idempotency-key": token },
      data: { input: { type: "prompt", text: "等待中断", attachments: [], skills: [] }, options },
    });
  const limited = { ...task, sandboxMode: "read-only" };
  const turn = await send(limited);
  expect(turn.status(), await turn.text()).toBe(201);
  const receipt = (await turn.json()) as { taskId: string; turn: { id: string } };
  expect(receipt.taskId).toBe(taskId);
  const read = async (): Promise<unknown> => (await request.get(url + "/settings")).json();
  expect(await read()).toEqual({ settings: limited });
  const reviewer = { ...limited, approvalsReviewer: "auto_review" };
  expect((await put(url + "/settings", reviewer)).status()).toBe(502);
  const stopped = await request.post(url + "/turns/" + receipt.turn.id + "/interrupt", {
    headers: { "idempotency-key": crypto.randomUUID() },
    data: { taskId },
  });
  expect(stopped.ok()).toBe(true);
  const edited = { ...limited, sandboxMode: "workspace-write" };
  expect((await put(url + "/settings", edited)).ok()).toBe(true);
  // 等价入口不会命中同一份 HTTP 缓存。核对持久回执时不能再次应用旧权限。
  const again = await send(limited, "/turns?engine=codex");
  expect(await again.json()).toMatchObject({ taskId, turn: { id: receipt.turn.id } });
  expect(await read()).toEqual({ settings: edited });
  expect((await send(reviewer, "/turns?engine=%63odex")).status()).toBe(409);
  expect((await send(reviewer, "/turns", "k".repeat(129))).status()).toBe(400);
  expect(await read()).toEqual({ settings: edited });
});

test("队列立即发送迟到时不创建新回合，原消息仍可手动发送", async ({ request }) => {
  const write = async (url: string, data: object, method = "POST") => {
    const res = await request.fetch(url, {
      method,
      data,
      headers: { "idempotency-key": crypto.randomUUID() },
    });
    expect(res.ok(), await res.text()).toBe(true);
    return res.json() as Promise<unknown>;
  };
  const prompt = (text: string) => ({ type: "prompt", text, skills: [], attachments: [] });
  const base = "/v1/projects/codexly";
  const created = (await write(base + "/submissions", {
    type: "acp-prompt",
    engine: "codex",
    initialConfig: null,
    input: prompt("等待中断"),
  })) as { taskId: string; turn: { id: string } };
  const url = base + "/tasks/" + created.taskId;
  const queue = url + "/queue";
  const add = async (text: string) => {
    const item = (await write(queue, {
      input: prompt(text),
      clientUserMessageId: crypto.randomUUID(),
    })) as { queuedSubmission: { id: string } };
    return item.queuedSubmission.id;
  };
  // 编辑中的队首阻止自动续发。中断后再重排，单独验证迟到的手动请求。
  const draft = await add("编辑中");
  const update = (text: string, expectedRevision: number) =>
    request.put(queue + "/" + draft, {
      headers: { "idempotency-key": crypto.randomUUID() },
      data: { input: prompt(text), status: "editing", expectedRevision },
    });
  const edits = await Promise.all([update("编辑中 A", 1), update("编辑中 B", 1)]);
  expect(edits.map((r) => r.status()).sort()).toEqual([200, 409]);
  const stale = edits.find((r) => r.status() === 409);
  expect(await stale?.json()).toMatchObject({ code: "QUEUE_CHANGED" });
  const winner = edits[0].ok() ? "编辑中 A" : "编辑中 B";
  const remove = await request.delete(queue + "/" + draft, {
    headers: { "idempotency-key": crypto.randomUUID() },
    data: { expectedRevision: 1 },
  });
  expect(remove.status()).toBe(409);
  expect(await (await request.get(queue)).json()).toMatchObject({
    data: [{ id: draft, status: "editing", text: winner, revision: 2 }],
  });
  const queuedSubmissionId = await add("仅引导原回合");
  const expectedTurnId = created.turn.id;
  await write(url + "/turns/" + expectedTurnId + "/interrupt", { taskId: created.taskId });
  const snapshot = async (): Promise<unknown> => (await request.get(url)).json();
  const ended = { snapshot: { turns: [{ id: expectedTurnId, status: "interrupted" }] } };
  await expect.poll(snapshot).toMatchObject(ended);
  const expectedIds = [draft, queuedSubmissionId];
  await write(
    queue + "/reorder",
    { queuedSubmissionIds: [queuedSubmissionId, draft], expectedIds },
    "PUT",
  );
  const reordered = await request.put(queue + "/reorder", {
    headers: { "idempotency-key": crypto.randomUUID() },
    data: { queuedSubmissionIds: expectedIds, expectedIds },
  });
  expect(reordered.status()).toBe(409);
  const start = (data: object) =>
    request.post(queue + "/start", { data, headers: { "idempotency-key": crypto.randomUUID() } });
  const changed = await start({ queuedSubmissionId, expectedRevision: 2 });
  expect(changed.status()).toBe(409);
  expect(await changed.json()).toMatchObject({ code: "QUEUE_CHANGED" });
  const late = await start({ queuedSubmissionId, expectedTurnId });
  expect(late.status(), await late.text()).toBe(409);
  expect(await late.json()).toMatchObject({ code: "TURN_NOT_RUNNING", retryable: false });
  for (const invalid of [null, "", 123, "x".repeat(129)]) {
    expect((await start({ queuedSubmissionId, expectedTurnId: invalid })).status()).toBe(400);
  }
  const missing = await start({ queuedSubmissionId: crypto.randomUUID(), expectedTurnId });
  expect(missing.status()).toBe(404);
  expect(await missing.json()).toMatchObject({ code: "TASK_NOT_FOUND" });
  expect(await snapshot()).toMatchObject(ended);
  expect(await (await request.get(queue)).json()).toMatchObject({
    data: [
      { id: queuedSubmissionId, text: "仅引导原回合", status: "queued" },
      { id: draft, status: "editing" },
    ],
  });
  const explicitlySent = (await write(queue + "/start", { queuedSubmissionId })) as {
    turn: { id: string };
  };
  expect(explicitlySent.turn.id).not.toBe(expectedTurnId);
  expect(await (await request.get(queue)).json()).toMatchObject({ data: [{ id: draft }] });
});

test("两端同步 ACP 模型和审批，迟到的允许不能覆盖已生效的拒绝 @cross-browser", async ({
  browser,
  context,
  request,
  e2eServerUrl,
}) => {
  const base = "/v1/projects/codexly/tasks";
  const headers = () => ({ "idempotency-key": crypto.randomUUID() });
  const created = await request.post(base, { headers: headers(), data: { engine: "acp-fixture" } });
  expect(created.ok(), await created.text()).toBe(true);
  const {
    task: { id },
  } = (await created.json()) as { task: { id: string } };
  const task = base + "/" + id;
  const path = "/p/codexly/t/" + id;
  const desktop = await context.newPage();
  const phone = await browser.newPage({
    baseURL: e2eServerUrl,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  const release = Promise.withResolvers<undefined>();
  try {
    expect((await request.get(task + "/acp/session")).ok()).toBe(true);
    for (const page of [desktop, phone]) {
      await page.goto(path);
      await expect(page.getByRole("textbox", { name: "任务输入" })).toBeVisible();
    }
    const changed = await desktop.request.put(task + "/acp/config", {
      headers: headers(),
      data: { configId: "model", value: "second" },
    });
    expect(changed.ok(), await changed.text()).toBe(true);
    for (const page of [desktop, phone])
      await expect(page.locator("[data-acp-model-trigger]")).toContainText("协作模型");
    const prompt = desktop.getByRole("textbox", { name: "任务输入" });
    await prompt.fill("双端审批");
    await prompt.press("Enter");
    const allow = phone.getByRole("button", { name: "本次允许" });
    const deny = desktop.getByRole("button", { name: "本次拒绝" });
    await Promise.all([expect(allow).toBeVisible(), expect(deny).toBeVisible()]);
    // 只延迟移动端上行。两个客户端都使用真实的 HTTP、订阅和宿主应答通道。
    const sent = Promise.withResolvers<undefined>();
    await phone.route("**/pending-requests/*/resolve", async (route) => {
      sent.resolve(undefined);
      await release.promise;
      await route.continue();
    });
    const late = phone.waitForResponse((response) => response.url().endsWith("/resolve"));
    await allow.click();
    await sent.promise;
    await deny.click();
    for (const page of [desktop, phone]) {
      await expect(page.getByText("审批结果 deny", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "本次允许" })).toHaveCount(0);
    }
    release.resolve(undefined);
    const response = await late;
    expect(response.status(), await response.text()).toBe(409);
    expect(await response.json()).toMatchObject({ code: "PENDING_REQUEST_EXPIRED" });
    await phone.reload();
    await expect(phone.getByText("审批结果 deny", { exact: true })).toBeVisible();
    await expect(phone.getByRole("button", { name: "本次允许" })).toHaveCount(0);
  } finally {
    release.resolve(undefined);
    await phone.close();
  }
});

test("提示词编辑期间实时接收另一端的变更且保留草稿 @cross-browser", async ({
  context,
  request,
}) => {
  const page = await context.newPage();
  const api = "/v1/saved-prompts";
  const id = crypto.randomUUID();
  const name = "提示词" + id;
  const save = async (content: string) => {
    const response = await request.post(api, {
      data: { action: "save", prompt: { id, name, content, projectId: "codexly" } },
    });
    expect(response.ok(), await response.text()).toBe(true);
  };
  try {
    await save("原始内容");
    await page.goto("/p/codexly");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "常用提示词", exact: true }).click();
    await page.getByRole("button", { name: "编辑" + name }).click();
    const draft = page.getByRole("textbox", { name: "提示词内容" });
    await expect(draft).toHaveValue("原始内容");
    await draft.fill("本端草稿");
    // 弹窗保留打开状态，不通过窗口切换、重新导航或聚焦触发刷新。
    await save("另一端的更新");
    await expect(page.locator("#settings-panel-prompts").getByText("另一端的更新")).toBeAttached();
    await expect(draft).toHaveValue("本端草稿");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("提示词已被修改或删除");
    await expect(draft).toHaveValue("本端草稿");
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await page.getByRole("button", { name: "放弃修改" }).click();
    await page.getByRole("button", { name: "删除" + name }).click();
    await save("删除前的新内容");
    await page.getByRole("button", { name: "确认删除" }).click();
    await expect(page.getByText(/提示词已被修改或删除/u)).toBeVisible();
    const result = await request.post(api, { data: { action: "list" } });
    expect(await result.json()).toContainEqual(
      expect.objectContaining({ id, content: "删除前的新内容" }),
    );
  } finally {
    await page.close();
    await request.post(api, { data: { action: "remove", id } });
  }
});
