import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { expect, it } from "vitest";

const plugin = resolve("tools/oxlint-plugin/index.mjs");
const rules = {
  "no-raw-resize-observer": "new ResizeObserver(() => {});",
  "no-native-title-tooltip": '<button title="Copy">Copy</button>',
  "no-sparkles-icon": 'import { Sparkles as Icon } from "lucide-react"; <Icon />',
  "max-settings-description-length": `<SettingsRow description="${"长".repeat(81)}" />`,
  "no-atomic-style-overrides":
    'import { Button as Action } from "@codexly/ui/core/button"; <Action className={cn("grow", active && "sm:px-8")} />',
  "no-outset-state-indicators":
    '<div className="overflow-hidden"><button className="focus-visible:ring-2" /></div>',
  "no-test-waits": "await new Promise(resolve => setTimeout(resolve, 50));",
  "no-untracked-skip": 'import { test as check } from "vitest"; check.skip("example", () => {});',
  "require-disposable-render":
    'import { render as mount } from "vitest-browser-react"; const screen = await mount(<div />);',
};

function lint(code: string, rule: string, fixture = "fixture.browser.test.tsx") {
  const directory = mkdtempSync(join(tmpdir(), "codexly-oxlint-"));
  try {
    const config = join(directory, ".oxlintrc.json");
    const file = join(directory, fixture);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      config,
      JSON.stringify({
        jsPlugins: [{ name: "codexly", specifier: plugin }],
        categories: { correctness: "off" },
        rules: { [`codexly/${rule}`]: "error" },
      }),
    );
    writeFileSync(file, code);
    return spawnSync(
      process.execPath,
      [resolve("node_modules/oxlint/bin/oxlint"), "-c", config, file, "-f", "json"],
      { encoding: "utf8" },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it.each(Object.entries(rules))("reports %s through the Oxlint CLI", (rule, code) => {
  const result = lint(code, rule);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(1);
  expect(result.stdout).toContain(`codexly(${rule})`);
});

it.each([
  [
    "no-native-title-tooltip",
    'import { Button as Action } from "@codexly/ui/core/button"; <Action title="Copy" />',
  ],
  ["no-raw-resize-observer", "new window.ResizeObserver(() => {});"],
  ["no-raw-resize-observer", 'new globalThis["ResizeObserver"](() => {});'],
  ["no-sparkles-icon", 'import * as icons from "lucide-react"; <icons.Sparkles />'],
  [
    "max-settings-description-length",
    `export const settings = { accountDescription: "${"a".repeat(201)}" };`,
    "src/i18n/locales/en/settings.ts",
  ],
  [
    "no-outset-state-indicators",
    '<button className={active ? "focus-visible:ring-2" : "ring-inset"} />',
  ],
  ["no-test-waits", "for (; !ready;) await tick();"],
  ["no-test-waits", "await new Promise(requestAnimationFrame);"],
  ["no-test-waits", 'await element.waitForEvent("transitionend");'],
  ["no-untracked-skip", 'import * as runner from "vitest"; runner.it.skip("example", () => {});'],
  [
    "require-disposable-render",
    'import { render } from "./render-component.js"; const screen = await render(<div />);',
  ],
])("reports alternate syntax for %s", (rule, code, fixture = "fixture.browser.test.tsx") => {
  const result = lint(code, rule, fixture);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(1);
  expect(result.stdout).toContain(`codexly(${rule})`);
});

it.each([
  ["no-native-title-tooltip", '<><iframe title="Document" /><SettingsRow title="Name" /></>'],
  [
    "no-raw-resize-observer",
    'let observer: ResizeObserver; typeof ResizeObserver !== "undefined";',
  ],
  ["no-sparkles-icon", 'import { GitCommit } from "lucide-react"; <GitCommit />'],
  ["max-settings-description-length", `<SettingsRow description="${"短".repeat(80)}" />`],
  [
    "no-atomic-style-overrides",
    'import { Button } from "@codexly/ui/core/button"; <Button size="sm" className="ml-2 self-start" />',
  ],
  ["no-outset-state-indicators", '<button className={cn("focus-visible:ring-2", "ring-inset")} />'],
  ["no-test-waits", "await expect.element(row).toBeVisible(); vi.advanceTimersByTime(50);"],
  [
    "no-untracked-skip",
    'import { test } from "vitest";\n// quarantine: #1234 浏览器上游缺陷\ntest.skip("example", () => {});',
  ],
  [
    "require-disposable-render",
    'import { render } from "./render-component.js"; await using screen = await render(<div />);',
  ],
])("accepts valid code for %s", (rule, code) => {
  const result = lint(code, rule);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
});

it.each([".oxlintrc.json", "desktop/.oxlintrc.json"])("%s loads the shared plugin", (path) => {
  const config = readFileSync(path, "utf8");
  expect(config).toContain("tools/oxlint-plugin/index.mjs");
  for (const rule of Object.keys(rules)) expect(config).toContain(`"codexly/${rule}": "error"`);
});
