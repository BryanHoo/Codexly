import type { Page } from "@playwright/test";
import { LAN_PAIRING_CODE, expect, startWorkbenchFixture, test } from "./fixtures/lan-access.js";

async function openServers(page: Page) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("region", { name: "全局设置" });
  await settings.getByRole("button", { name: "服务器", exact: true }).click();
  return settings;
}

test("本机管理多台 LAN 服务器，验证配对、修改、排序、重连和移除 @cross-browser", async ({
  page,
  lanServerUrl,
}) => {
  const local = await startWorkbenchFixture("local");
  const other = await startWorkbenchFixture("lan");
  try {
    await page.goto(local.url + "/p/codexly/t/task-realtime");
    const settings = await openServers(page);
    const add = async (name: string, address: string, wrong = false) => {
      await settings.getByRole("button", { name: "添加服务器" }).click();
      await settings.getByLabel("名称", { exact: true }).fill(name);
      await settings.getByLabel("局域网地址", { exact: true }).fill(address);
      const code = settings.getByLabel("访问密钥", { exact: true });
      const submit = settings.getByRole("button", { name: "配对并添加" });
      if (wrong) {
        await code.fill("invalid");
        await submit.click();
        await expect(settings.getByText("配对失败，请检查访问密钥。")).toBeVisible();
        await expect(code).toBeFocused();
      }
      await code.fill(LAN_PAIRING_CODE);
      await expect(code).toHaveAttribute("aria-invalid", "false");
      await submit.click();
      await expect(settings.getByRole("group", { name, exact: true })).toContainText("在线");
    };
    await add("书房 Mac", lanServerUrl, true);
    await add("工作站", other.url);
    await settings.getByRole("button", { name: "上移 工作站" }).click();
    const first = settings.getByRole("group", { name: "工作站", exact: true });
    await expect(
      settings.getByRole("group", { name: /^工作站$|^书房 Mac$/u }).first(),
    ).toHaveAccessibleName("工作站");
    await first.getByRole("button", { name: "断开", exact: true }).click();
    await expect(first).toContainText("已断开");
    await first.getByRole("button", { name: "重新连接" }).click();
    await expect(first).toContainText("在线");
    await first.getByRole("button", { name: "编辑 工作站" }).click();
    await expect(settings.getByLabel("访问密钥", { exact: true })).toHaveValue("");
    await settings.getByLabel("名称", { exact: true }).fill("服务器 2");
    await settings.getByRole("button", { name: "保存", exact: true }).click();
    await expect(settings.getByRole("group", { name: "服务器 2", exact: true })).toContainText(
      "在线",
    );
    await page.reload();
    const restored = await openServers(page);
    await expect(
      restored.getByRole("group", { name: /^服务器 2$|^书房 Mac$/u }).first(),
    ).toHaveAccessibleName("服务器 2");
    await page.setViewportSize({ width: 390, height: 844 });
    const remove = restored.getByRole("button", { name: "移除 服务器 2" });
    await expect(remove).toBeInViewport();
    await restored.getByRole("button", { name: "移除 服务器 2" }).click();
    await restored.getByRole("button", { name: "确认移除" }).click();
    await expect(restored.getByRole("group", { name: "服务器 2" })).toHaveCount(0);
    await expect(restored.getByRole("group", { name: "书房 Mac", exact: true })).toContainText(
      "在线",
    );
    expect(await page.context().cookies()).toEqual([]);
  } finally {
    await Promise.all([local.stop(), other.stop()]);
  }
});
