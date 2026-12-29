import type { AcpConfigOption } from "@codexly/protocol";
import { AcpModelSelector } from "@codexly/ui/core/acp-model-selector";
import { expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { render } from "./render-component.js";
import "../../src/shared/styles/globals.css";

const storageKey = "codexly:acp-model-favorites:v1";
const options: AcpConfigOption[] = [
  {
    id: "model",
    name: "模型",
    type: "select",
    currentValue: "sol",
    options: [
      { value: "sol", name: "Sol" },
      { value: "luna", name: "Luna" },
    ],
  },
];

it("历史收藏下架后仍可取消收藏，提交待确认期间仍显示其他 Agent", async () => {
  const previous = localStorage.getItem(storageKey);
  localStorage.setItem(
    storageKey,
    JSON.stringify([{ engine: "codex", optionId: "model", value: "retired", name: "Retired" }]),
  );
  try {
    const select = vi.fn();
    await using screen = await render(
      <AcpModelSelector
        engine="codex"
        engines={["codex", "acp-fixture"]}
        options={options}
        catalog={{ "acp-fixture": { configOptions: options } }}
        disabled={false}
        error={null}
        locked
        selectDefaultEngine={vi.fn()}
        onSelect={select}
      />,
    );
    await screen.getByRole("button", { name: "Sol", exact: true }).click();
    await screen.getByRole("tab", { name: "fixture" }).click();
    await expect.element(screen.getByRole("option", { name: "Sol" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await screen.getByRole("tab", { name: "收藏" }).click();
    await expect.element(screen.getByRole("option", { name: "Retired 不可用" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await screen.getByRole("button", { name: "取消收藏 Retired" }).click();
    await expect.element(screen.getByText("暂无收藏")).toBeVisible();
    expect(select).not.toHaveBeenCalled();
  } finally {
    if (previous === null) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, previous);
  }
});

it("重新打开时优先显示当前模型所在的收藏，取消收藏后回到当前 Agent", async () => {
  const previous = localStorage.getItem(storageKey);
  localStorage.removeItem(storageKey);
  try {
    await using screen = await render(
      <AcpModelSelector
        engine="codex"
        options={options}
        disabled={false}
        error={null}
        onSelect={vi.fn()}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Sol", exact: true });
    const agent = screen.getByRole("tab", { name: "Codex" });
    const favorites = screen.getByRole("tab", { name: "收藏" });
    await trigger.click();
    await expect.element(agent).toHaveAttribute("aria-selected", "true");
    await screen.getByRole("button", { name: "收藏 Luna", exact: true }).click();
    await screen.getByRole("button", { name: "收藏 Sol", exact: true }).click();
    await userEvent.keyboard("{Escape}");

    await trigger.click();
    await expect.element(favorites).toHaveAttribute("aria-selected", "true");
    await screen.getByRole("button", { name: "取消收藏 Sol", exact: true }).click();
    await expect.element(screen.getByRole("option", { name: "Luna" })).toBeVisible();
    await userEvent.keyboard("{Escape}");

    // Luna 仍在收藏中，此时默认标签应由当前模型 Sol 决定。
    await trigger.click();
    await expect.element(agent).toHaveAttribute("aria-selected", "true");
  } finally {
    if (previous === null) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, previous);
  }
});
