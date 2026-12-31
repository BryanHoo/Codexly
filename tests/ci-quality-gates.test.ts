import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

describe("CI 质量门禁", () => {
  it("使用 Oxlint 执行静态检查并移除 ESLint 工具链", () => {
    const packageJson = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const workspaceConfig = readFileSync(join(process.cwd(), "pnpm-workspace.yaml"), "utf8");
    const oxlintConfigPath = join(process.cwd(), ".oxlintrc.json");

    expect(existsSync(oxlintConfigPath)).toBe(true);
    expect(existsSync(join(process.cwd(), "eslint.config.mjs"))).toBe(false);

    // 配置存在后继续验证 type-aware、React 与无障碍规则没有在迁移中降级。
    const oxlintConfig = JSON.parse(readFileSync(oxlintConfigPath, "utf8")) as {
      options: { typeAware: boolean };
      overrides: {
        files: string[];
        plugins?: string[];
        rules: Record<string, unknown>;
      }[];
    };
    const webOverride = oxlintConfig.overrides.find((override) =>
      override.files.includes("apps/web/**/*.{ts,tsx}"),
    );
    const sourceOverride = oxlintConfig.overrides.find((override) =>
      override.files.includes("**/*.{js,mjs,cjs,ts,tsx}"),
    );

    expect(packageJson.scripts["lint"]).toBe(
      "oxlint . --disable-nested-config --ignore-pattern 'desktop/**' --max-warnings 0 --report-unused-disable-directives",
    );
    expect(packageJson.devDependencies["oxlint"]).toBe("catalog:");
    expect(packageJson.devDependencies["oxlint-tsgolint"]).toBe("catalog:");
    expect(
      Object.keys(packageJson.devDependencies).filter((name) => name.includes("eslint")),
    ).toEqual([]);
    expect(workspaceConfig).toContain("  oxlint: 1.80.0");
    expect(workspaceConfig).toContain("  oxlint-tsgolint: 7.0.2001");
    expect(workspaceConfig).not.toMatch(/^\s+eslint(?:-|:)/m);
    expect(oxlintConfig.options.typeAware).toBe(true);
    expect(sourceOverride?.rules["max-lines"]).toEqual([
      "error",
      { max: 500, skipBlankLines: false, skipComments: false },
    ]);
    expect(webOverride?.plugins).toEqual(["jsx-a11y", "react"]);
    expect(webOverride?.rules["react/exhaustive-deps"]).toBe("error");
    expect(webOverride?.rules["react/rules-of-hooks"]).toBe("error");
    expect(webOverride?.rules["jsx-a11y/alt-text"]).toBe("error");
  });

  it("统一 Node.js 与 pnpm 版本执行 CI 和 Release 门禁", () => {
    const packageJson = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
      engines: { node: string };
      packageManager: string;
    };
    const desktopPackageJson = JSON.parse(
      readFileSync(join(process.cwd(), "desktop/package.json"), "utf8"),
    ) as { engines: { node: string }; packageManager: string };
    const nodeVersion = readFileSync(join(process.cwd(), ".node-version"), "utf8").trim();
    const ciWorkflow = readFileSync(join(process.cwd(), ".github/workflows/ci.yml"), "utf8");
    const releaseWorkflow = readFileSync(
      join(process.cwd(), ".github/workflows/release.yml"),
      "utf8",
    );
    const desktopQualityWorkflow = readFileSync(
      join(process.cwd(), ".github/workflows/desktop-quality.yml"),
      "utf8",
    );
    const desktopWebviewWorkflow = readFileSync(
      join(process.cwd(), ".github/workflows/desktop-webview.yml"),
      "utf8",
    );
    const buildConfig = readFileSync(join(process.cwd(), "tsup.config.ts"), "utf8");

    expect(packageJson.engines.node).toBe(">=24.0.0");
    expect(desktopPackageJson.engines.node).toBe(packageJson.engines.node);
    expect(packageJson.packageManager).toBe("pnpm@11.22.0");
    expect(desktopPackageJson.packageManager).toBe(packageJson.packageManager);
    expect(nodeVersion).toBe("24.19.0");
    for (const workflow of [
      ciWorkflow,
      releaseWorkflow,
      desktopQualityWorkflow,
      desktopWebviewWorkflow,
    ]) {
      expect(workflow).toContain("node-version-file: .node-version");
      expect(workflow).not.toMatch(/node-version: \d+/);
    }
    expect(buildConfig).toContain('target: "node24"');
  });

  it("安装支持 Trusted Publisher 的 npm CLI", () => {
    const workflow = readFileSync(join(process.cwd(), ".github/workflows/release.yml"), "utf8");
    const publishingSetupStart = workflow.indexOf("      - name: Setup publishing npm\n");
    const publishStart = workflow.indexOf("      - name: Publish with provenance\n");

    expect(publishingSetupStart).toBeGreaterThanOrEqual(0);
    expect(publishStart).toBeGreaterThan(publishingSetupStart);

    const publishingSetup = workflow.slice(publishingSetupStart, publishStart);
    const version = /^\s*run: npm install --global npm@11\.(\d+)\.\d+$/mu.exec(publishingSetup);
    // npm 11.21 起支持通过 Trusted Publisher 发布到独立的分发标签。
    expect(Number(version?.[1])).toBeGreaterThanOrEqual(21);
  });

  it("使用 Trusted Publisher OIDC 发布 npm 包", () => {
    const workflow = readFileSync(join(process.cwd(), ".github/workflows/release.yml"), "utf8");
    const publishStart = workflow.indexOf("      - name: Publish with provenance\n");
    const publishJobEnd = workflow.indexOf("\n  publish-desktop:\n", publishStart);

    expect(publishStart).toBeGreaterThanOrEqual(0);
    expect(publishJobEnd).toBeGreaterThan(publishStart);

    // Trusted Publisher 通过 id-token 权限换取短期凭据，流水线不再读取长期 Token。
    expect(workflow).not.toContain("secrets.NPM_TOKEN");
    expect(workflow).not.toContain("NODE_AUTH_TOKEN");
    expect(workflow.slice(publishStart, publishJobEnd)).toContain(
      'npm publish "${package_tarball}" --access public --provenance',
    );
  });

  it("应用包只通过 ACP 目录获取 Agent", () => {
    const lock = readFileSync(join(process.cwd(), "pnpm-lock.yaml"), "utf8");
    const tauri = readFileSync(join(process.cwd(), "desktop/src-tauri/build.rs"), "utf8");
    for (const name of ["@openai/codex", "packages/provider-codex:"]) {
      expect(lock).not.toContain(name);
    }
    expect(tauri).not.toContain("get_configured_engines");
    expect(tauri).not.toContain("save_global_instructions");
    expect(tauri).not.toContain('"acp_agent_request"');
    expect(tauri).not.toContain('"acp_task_request"');
    expect(tauri).toContain('"daemon_request"');
    expect(tauri).toContain('"daemon_subscribe"');
  });

  it("分离增量构建与 Release clean build", () => {
    const packageJson = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const workflow = readFileSync(join(process.cwd(), ".github/workflows/release.yml"), "utf8");
    const qualityStepStart = workflow.indexOf("      - name: Run quality gates\n");
    const qualityStepEnd = workflow.indexOf("      - name: Extract release notes\n");
    const qualityCommands = workflow
      .slice(qualityStepStart, qualityStepEnd)
      .split("\n")
      .map((line) => line.trim());

    expect(packageJson.scripts["build"]).toBe(
      "pnpm run typecheck && pnpm --filter @codexly/web build && pnpm run build:node",
    );
    expect(packageJson.scripts["build"]).not.toContain("pnpm run clean");
    expect(packageJson.scripts["build:clean"]).toBe("pnpm run clean && pnpm run build");
    expect(qualityCommands).toContain("CODEXLY_RELEASE_BUILD=1 pnpm run build:clean");
    expect(qualityCommands).not.toContain("pnpm run build");
  });

  it("将 Release 单元测试拆分为独立单 worker 进程", () => {
    const workflow = readFileSync(join(process.cwd(), ".github/workflows/release.yml"), "utf8");
    const qualityStepStart = workflow.indexOf("      - name: Run quality gates\n");
    const qualityStepEnd = workflow.indexOf("      - name: Extract release notes\n");

    expect(qualityStepStart).toBeGreaterThanOrEqual(0);
    expect(qualityStepEnd).toBeGreaterThan(qualityStepStart);

    const qualityStep = workflow.slice(qualityStepStart, qualityStepEnd);
    const testCommand =
      "CI='' pnpm exec vitest run --pool forks --maxWorkers 1 --no-file-parallelism --passWithNoTests";
    const testGroups = [
      "apps/web",
      "packages/client packages/protocol packages/frontend-core packages/ui packages/workbench evals",
      '"$PWD"/src/*.test.ts "$PWD"/tests/*.test.ts --exclude packages/protocol/src/app-update.test.ts',
    ];

    for (const testGroup of testGroups) {
      expect(qualityStep).toContain(`${testCommand} ${testGroup}`);
    }
    expect(qualityStep.match(/CI='' pnpm exec vitest run/gu)).toHaveLength(testGroups.length);

    for (const gate of [
      "pnpm run audit:prod",
      "pnpm run format:check",
      "pnpm run lint",
      "pnpm run lint:architecture",
      "pnpm run test:performance",
      "pnpm run build:clean",
      "pnpm run bundle:check",
      "pnpm run package:check",
    ]) {
      expect(qualityStep).toContain(gate);
    }
  });

  it("限制 CI 测试 worker 数量并避免重复创建子进程", () => {
    const vitestConfig = readFileSync(join(process.cwd(), "vitest.config.ts"), "utf8");
    const playwrightConfig = readFileSync(join(process.cwd(), "playwright.config.ts"), "utf8");

    expect(vitestConfig).toContain('process.env["CI"] ? { maxWorkers: 2, pool: "threads" } : {}');
    expect(playwrightConfig).toContain('process.env["CI"] ? { workers: 2 } : {}');
  });

  it("保留并上传 CI 与 Release 浏览器测试的失败现场", () => {
    const playwrightConfig = readFileSync(join(process.cwd(), "playwright.config.ts"), "utf8");
    expect(playwrightConfig).toContain('screenshot: "only-on-failure"');
    expect(playwrightConfig).toContain('trace: "on-first-retry"');

    for (const workflowPath of [".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
      const workflow = readFileSync(join(process.cwd(), workflowPath), "utf8");
      const e2eJob = workflow.split("\n  e2e:\n")[1]?.split(/\n {2}[\w-]+:\n/u)[0];
      expect(e2eJob, workflowPath).toBeDefined();
      const uploadStep = e2eJob?.split("- name: Upload browser test failure artifacts\n")[1];
      expect(uploadStep, workflowPath).toBeDefined();
      expect(uploadStep).toContain("if: failure()");
      expect(uploadStep).toMatch(/uses: actions\/upload-artifact@[a-f0-9]{40}/u);
      expect(uploadStep).toContain("name: e2e-failure-${{ matrix.os }}");
      expect(uploadStep).toContain("path: test-results/");
      expect(uploadStep).toContain("retention-days: 7");
    }
  });

  it("仅在 Linux quality job 中执行覆盖率阈值检查", () => {
    const packageJson = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const workflow = readFileSync(join(process.cwd(), ".github/workflows/ci.yml"), "utf8");
    const qualityJobStart = workflow.indexOf("\n  quality:\n");
    const qualityJobEnd = workflow.indexOf("\n  macos-smoke:\n", qualityJobStart);

    expect(packageJson.scripts["test:coverage"]).toContain("--coverage");
    expect(qualityJobStart).toBeGreaterThanOrEqual(0);
    expect(qualityJobEnd).toBeGreaterThan(qualityJobStart);

    const qualityJob = workflow.slice(qualityJobStart, qualityJobEnd);
    // 条件必须绑定矩阵 OS，避免 Windows 重复生成覆盖率报告。
    expect(qualityJob).toContain(`      - name: Enforce coverage thresholds
        if: matrix.os == 'ubuntu-latest'
        run: pnpm run test:coverage`);
    expect(workflow.match(/run: pnpm run test:coverage/g)).toHaveLength(1);
  });
});
