import { expect, it } from "vitest";
import { shouldEnableWorkbenchSkills } from "./workbench-query-availability.js";

it("按后台声明的能力区分临时会话技能和项目技能", () => {
  const skills = { list: true, use: true };
  expect(shouldEnableWorkbenchSkills(undefined, false)).toBe(false);
  expect(shouldEnableWorkbenchSkills({ skills: { ...skills, list: false } }, false)).toBe(false);
  expect(shouldEnableWorkbenchSkills({ skills }, true)).toBe(true);
  expect(shouldEnableWorkbenchSkills({ skills, runtime: "acp" }, true)).toBe(false);
  expect(shouldEnableWorkbenchSkills({ skills, runtime: "acp" }, false)).toBe(true);
});
