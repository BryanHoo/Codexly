import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { WebAccessStatus } from "@codexly/protocol";
import { registerFixtureAgents } from "../../src/rust-web-server.js";

test("本机设置密钥、其他设备配对和更换密钥撤销旧会话 @cross-browser", async ({ page, browser }) => {
  const run = process.env["CODEXLY_E2E_RUN_DIRECTORY"];
  if (!run) throw new Error("Missing E2E build");
  const dist = join(run, "dist");
  const suffix = process.platform === "win32" ? ".exe" : "";
  const data = await mkdtemp(join(tmpdir(), "codexly-web-access-"));
  registerFixtureAgents(data, join(dist, "fake-acp-agent.mjs"));
  const child = spawn(
    join(dist, `codexly-web-server-${process.platform}-${process.arch}${suffix}`),
    ["--desktop-web"],
    {
      env: {
        ...process.env,
        HOME: data,
        USERPROFILE: data,
        CODEX_HOME: join(data, ".codex"),
        CODEXLY_LAN_PASSWORD: undefined,
      },
      windowsHide: true,
    },
  );
  const exited = once(child, "exit");
  const remote = await browser.newContext({ locale: "zh-CN" });
  try {
    // 通过与桌面相同的私有管道启动独立站点，后续所有变更都由浏览器实际提交。
    const send = (value: unknown) => {
      const bytes = Buffer.from(JSON.stringify(value));
      const len = Buffer.alloc(4);
      len.writeUInt32BE(bytes.length);
      child.stdin.write(Buffer.concat([len, bytes]));
    };
    let ready = Buffer.alloc(0);
    child.stdout.on("data", (chunk: Buffer) => {
      ready = Buffer.concat([ready, chunk]);
    });
    send({
      runtime: {
        applicationDirectory: data,
        legacyDirectories: [],
        acpHost: join(dist, "acp-host" + suffix),
        migrateInstructions: false,
        idleTimeoutMs: 300,
      },
      staticRoot: join(dist, "web"),
    });
    send(null);
    await expect
      .poll(() => ready.length >= 4 && ready.length === 4 + ready.readUInt32BE(0))
      .toBe(true);
    const { body: status } = JSON.parse(ready.subarray(4).toString()) as { body: WebAccessStatus };
    if (!status.enabled) throw new Error("Web service unavailable");
    const local = status.localUrl;
    await page.goto(local);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("searchbox", { name: "搜索设置" }).fill("局域网");
    await page.getByRole("button", { name: "Web 访问" }).click();
    await expect(page.getByText(local)).toBeVisible();
    await expect(page.getByRole("switch", { name: "启动 Web 服务" })).toHaveCount(0);
    await page.getByRole("button", { name: "设置密钥并开启" }).click();
    const key = " Aa4" + randomUUID() + " ";
    await page.getByLabel("新访问密钥", { exact: true }).fill(key);
    await page.getByRole("button", { name: "保存并开启局域网" }).click();
    const toggle = page.getByRole("switch", { name: "允许局域网访问" });
    await expect(toggle).toBeChecked();
    const current = (await (
      await page.request.get(local + "/v1/web-access")
    ).json()) as WebAccessStatus;
    if (!current.enabled || !current.lanPort) throw new Error("LAN unavailable");
    const lan = "http://127.0.0.1:" + String(current.lanPort);
    expect((await remote.request.get(lan + "/v1/projects")).status()).toBe(401);
    const device = await remote.newPage();
    await device.goto(lan);
    await device.getByLabel("访问密码").fill(key);
    await device.getByRole("button", { name: "配对" }).click();
    await device.getByRole("button", { name: "设置", exact: true }).click();
    await expect(device.getByRole("button", { name: "Web 访问" })).toHaveCount(0);
    await device.getByRole("button", { name: "局域网访问" }).click();
    await expect(device.getByRole("button", { name: "退出局域网访问" })).toBeVisible();
    const files = page.getByRole("switch", { name: "允许访问工作区外的文件" });
    await expect(files).not.toBeChecked();
    await files.click();
    await expect(files).toBeChecked();
    expect((await remote.request.get(lan + "/v1/projects")).status()).toBe(200);
    await page.getByRole("button", { name: "更换密钥" }).click();
    await page.getByRole("button", { name: "随机生成" }).click();
    await page.getByRole("button", { name: "保存新密钥" }).click();
    await expect(page.getByRole("button", { name: "更换密钥" })).toBeVisible();
    expect((await remote.request.get(lan + "/v1/projects")).status()).toBe(401);
    await device.reload();
    await expect(device.getByLabel("访问密码")).toBeVisible();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    expect((await page.request.get(local + "/v1/projects")).status()).toBe(200);
  } finally {
    child.stdin.end();
    try {
      await remote.close();
    } finally {
      await exited;
      await rm(data, { recursive: true, force: true, maxRetries: 5 });
    }
  }
});
