import { getProjectTargetAbsolutePath } from "./project-open-menu-model.js";

import type { AgentSkill, ProjectFileSearchEntry } from "@codexly/protocol";
import { describe, expect, it } from "vitest";

import {
  fileReferencePlainText,
  parsePromptReferenceText,
  createPromptSkillContentFromSubmission,
  appendPromptFileReference,
  createPromptSkillContent,
  insertPromptFileReference,
  insertPromptSkill,
  serializePromptSkillContent,
  toPromptSkillSubmission,
} from "./prompt-content.js";

const skill: AgentSkill = {
  description: "审查认证边界",
  displayName: "Security review",
  id: "skill-security",
  name: "review-security",
  scope: "system",
};

const sourceFile: ProjectFileSearchEntry = {
  name: "main.tsx",
  path: "src/main.tsx",
  rootId: "root-primary",
  rootPath: "/workspace/primary",
};
const testFile: ProjectFileSearchEntry = {
  name: "main.test.tsx",
  path: "src/main.test.tsx",
  rootId: "root-primary",
  rootPath: "/workspace/primary",
};

describe("prompt file reference content", () => {
  it("appends a unique file or directory reference after existing draft text", () => {
    const withFile = appendPromptFileReference(createPromptSkillContent("Review this"), sourceFile);
    const withDirectory = appendPromptFileReference(withFile, {
      name: "components",
      path: "src/components",
      rootId: "root-primary",
      rootPath: "/workspace/primary",
    });

    expect(serializePromptSkillContent(withDirectory)).toBe(
      "Review this @/workspace/primary/src/main.tsx @/workspace/primary/src/components ",
    );
    expect(appendPromptFileReference(withDirectory, sourceFile)).toBe(withDirectory);
  });

  it("replaces mention ranges while preserving text and Skill token order", () => {
    const withSkill = insertPromptSkill(
      createPromptSkillContent("/security 请检查 @main 后续"),
      { end: 9, start: 0 },
      skill,
    );
    const withFile = insertPromptFileReference(withSkill, { end: 26, start: 21 }, sourceFile);

    expect(serializePromptSkillContent(withFile)).toBe(
      "$review-security 请检查 @/workspace/primary/src/main.tsx 后续",
    );
    expect(toPromptSkillSubmission(withFile)).toEqual({
      skills: [skill],
      text: "$review-security 请检查 @/workspace/primary/src/main.tsx 后续",
    });
  });

  it("keeps adjacent text outside a submitted file reference", () => {
    const gitignoreFile: ProjectFileSearchEntry = {
      name: ".gitignore",
      path: ".gitignore",
      rootId: "root-primary",
      rootPath: "/workspace/primary",
    };

    expect(
      toPromptSkillSubmission([
        { file: gitignoreFile, type: "file" },
        { text: "读取文件", type: "text" },
      ]),
    ).toEqual({
      skills: [],
      text: "@/workspace/primary/.gitignore 读取文件",
    });
  });

  it("serializes Windows roots with native separators", () => {
    expect(
      serializePromptSkillContent([
        {
          file: {
            name: "main.tsx",
            path: "src/main.tsx",
            rootId: "root-windows",
            rootPath: "C:\\workspace\\Codexly",
          },
          type: "file",
        },
      ]),
    ).toBe("@C:\\workspace\\Codexly\\src\\main.tsx");
  });

  it("deduplicates selected references by root identity", () => {
    const once = appendPromptFileReference(createPromptSkillContent("对比 "), sourceFile);
    const duplicate = appendPromptFileReference(once, sourceFile);
    const withTest = appendPromptFileReference(duplicate, testFile);
    const secondaryFile = {
      ...sourceFile,
      rootId: "root-secondary",
      rootPath: "/workspace/secondary",
    };
    const withSecondary = appendPromptFileReference(withTest, secondaryFile);

    expect(serializePromptSkillContent(duplicate)).toBe("对比 @/workspace/primary/src/main.tsx ");
    expect(serializePromptSkillContent(withSecondary)).toContain(
      "@/workspace/secondary/src/main.tsx",
    );
    expect(serializePromptSkillContent(withSecondary)).toContain(
      "@/workspace/primary/src/main.test.tsx",
    );
    expect(serializePromptSkillContent(withSecondary)).toContain(
      "@/workspace/secondary/src/main.tsx",
    );
  });
});

describe("Codex 引用提交", () => {
  it("同时提交可见的 $skill 正文和结构化 skill，文件保持 @path 文本", () => {
    const content = [
      { skill, type: "skill" as const },
      { text: " 检查 ", type: "text" as const },
      { file: sourceFile, type: "file" as const },
    ];
    expect(toPromptSkillSubmission(content)).toEqual({
      skills: [skill],
      text: `$review-security 检查 ${fileReferencePlainText(sourceFile)}`,
    });
    expect(toPromptSkillSubmission(content).text).toBe(serializePromptSkillContent(content));
  });

  it("从队列恢复时不重复插入已在正文中的 $skill", () => {
    const text = "$review-security 检查代码";
    const content = createPromptSkillContentFromSubmission(text, [skill]);
    expect(serializePromptSkillContent(content)).toBe(text);
    expect(toPromptSkillSubmission(content)).toEqual({ skills: [skill], text });
  });

  it("标点紧邻 $skill 时仍保留结构化引用", () => {
    const content = parsePromptReferenceText("请 $review-security, 然后提交", [], [skill]);
    expect(toPromptSkillSubmission(content)).toEqual({
      skills: [skill],
      text: "请 $review-security, 然后提交",
    });
  });
});

// 同一宿主路径必须在菜单与输入框引用中保持一致，不受浏览器系统影响。
it.each([
  ["/srv/project\\", "docs/a.txt", "/srv/project\\/docs/a.txt"],
  ["/srv/project", "docs/a\\b.txt", "/srv/project/docs/a\\b.txt"],
  ["C:\\work/project", "docs/a.txt", "C:\\work/project\\docs\\a.txt"],
])("保留宿主根目录 %s 的原始语义", (rootPath, path, expected) => {
  expect(getProjectTargetAbsolutePath(rootPath, path)).toBe(expected);
  expect(fileReferencePlainText({ rootPath, path })).toBe(`@${expected}`);
});
