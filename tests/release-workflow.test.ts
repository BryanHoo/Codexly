import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Windows' bash alias may launch WSL, which does not inherit these test variables.
const bash =
  process.platform === "win32"
    ? resolve(
        execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(),
        "../../../bin/bash.exe",
      )
    : "bash";

describe("release verification", () => {
  it("仅在 npm 明确返回版本不存在时发布独立适配器，通过后再验证三端安装", () => {
    const workflow = readFileSync(".github/workflows/release.yml", "utf8");
    const step = workflow
      .split("- name: Check CodeFree O ACP version")[1]
      ?.split("- name: Test and publish CodeFree O ACP")[0];
    const script = step?.split("run: |")[1]?.replace(/^ {10}/gmu, "");
    if (!script) throw new Error("缺少 ACP 发布版本检查");
    for (const status of [200, 404, 403, 429, 500]) {
      // 执行工作流原脚本，仅替换 registry 响应，验证失败时不会落入发布分支。
      const result = spawnSync(bash, ["-eu"], {
        input: `curl() { echo ${status.toString()}; }
GITHUB_OUTPUT="$(mktemp)"
trap 'rm -f "$GITHUB_OUTPUT"' EXIT
${script}
cat "$GITHUB_OUTPUT"`,
        encoding: "utf8",
      });
      expect(result.status, status.toString()).toBe(status === 200 || status === 404 ? 0 : 1);
      expect(result.stdout.includes("publish=true")).toBe(status === 404);
    }
    expect(workflow).toContain("if: steps.registry.outputs.publish == 'true'");
    expect(workflow).toContain("needs: [prepare, publish-codefree]");
    expect(workflow).toContain('npm publish "$archive" --access public --provenance');
  });

  it("blocks publication when any Apple signing or notarization credential is missing", () => {
    const workflow = readFileSync(".github/workflows/release.yml", "utf8");
    const prepare = workflow.split("\n  desktop-quality:")[0] ?? "";
    const step = prepare.split("- name: Verify macOS signing and notarization credentials")[1];
    expect(step, "Apple 凭据必须在 prepare 阶段校验，防止发布未公证的安装包").toBeDefined();
    const script = /run: \|\n([\s\S]*?)(?:\n\n|$)/.exec(step ?? "")?.[1]?.replace(/^ {10}/gmu, "");
    if (!script) throw new Error("Apple 凭据校验步骤缺少可执行的 run 脚本");
    const names = [
      "APPLE_CERTIFICATE",
      "APPLE_CERTIFICATE_PASSWORD",
      "APPLE_ID",
      "APPLE_PASSWORD",
      "APPLE_SIGNING_IDENTITY",
      "APPLE_TEAM_ID",
    ];
    const credentials = Object.fromEntries(names.map((name) => [name, `test-secret-${name}`]));
    // 执行实际发布门禁，逐项缺失都必须失败，且诊断不能泄露任何凭据值。
    for (const missing of names) {
      const result = spawnSync(bash, ["-eu"], {
        input: script,
        env: { ...process.env, ...credentials, [missing]: "" },
        encoding: "utf8",
      });
      expect(result.status, missing).not.toBe(0);
      expect(result.stderr).toContain(`${missing} is required`);
      expect(result.stdout + result.stderr).not.toContain("test-secret-");
    }
    const result = spawnSync(bash, ["-eu"], {
      input: script,
      env: { ...process.env, ...credentials },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout + result.stderr).not.toContain("test-secret-");
  });

  it("offers desktop downloads and web startup in both user-facing READMEs", () => {
    // 中文首页与英文正文分别校验对应安装指南与 Web 启动命令。
    for (const [readmePath, installationPath] of [
      ["README.md", "docs/user/installation.md"],
      ["README.en.md", "docs/user/installation.en.md"],
    ] as const) {
      const readme = readFileSync(readmePath, "utf8");

      expect(readme).toContain(installationPath);
      expect(readme).toContain("https://github.com/BryanHoo/Codexly/releases");
      expect(readme).toContain("npx --package @bryanhu/codexly@latest codexly start");
    }
  });

  it("keeps the Chinese and English READMEs mutually linked", () => {
    const chineseReadme = readFileSync("README.md", "utf8");
    const englishReadme = readFileSync("README.en.md", "utf8");

    expect(chineseReadme).toContain('href="./README.en.md"');
    expect(englishReadme).toContain('href="./README.md"');
  });

  it("documents npm installation and updates without overriding the default registry", () => {
    // 安装入口在两种语言的首页，详细更新步骤在各自 Web 指南中；兼容页无需重复。
    for (const documentPath of [
      "README.md",
      "README.en.md",
      "docs/user/web.md",
      "docs/user/web.en.md",
    ]) {
      const readme = readFileSync(documentPath, "utf8");

      expect(readme).not.toContain("--prefer-offline");
      expect(readme).toContain("npm install --global @bryanhu/codexly@latest");
      expect(readme).not.toContain("--registry=");
    }
  });

  it("gates publication on browser tests of the resolved release commit", () => {
    const workflow = readFileSync(".github/workflows/release.yml", "utf8");
    expect(workflow).toContain(
      "needs: [prepare, e2e, desktop-quality, desktop-webview, publish-desktop, web-native]",
    );
    expect(workflow).toContain("needs: [prepare, e2e, desktop-quality, desktop-webview]");
    expect(workflow).toContain("releaseDraft: true");
    expect(workflow).toContain("ref: ${{ needs.prepare.outputs.sha }}");
    expect(workflow).toContain("pnpm exec playwright test");
    expect(workflow).toContain("chromium firefox webkit");
    expect(workflow).toContain("os: [ubuntu-latest, windows-latest]");
    expect(workflow).toContain("os: [macos-15, macos-15-intel, windows-latest, ubuntu-24.04-arm]");
    expect(workflow).toContain("pattern: web-server-*");
    expect(workflow).toContain(
      'install -m 755 "$RUNNER_TEMP"/web-native/codexly-web-server-* dist/',
    );
    expect(workflow).not.toContain("CODEAGENT_RELEASE_TOKEN");
    expect(workflow).not.toContain("BryanHoo/Codexly");
    expect(workflow).not.toContain("mirror-desktop-updater");
  });

  it("publishes prerelease packages on the beta channel", () => {
    const workflow = readFileSync(".github/workflows/release.yml", "utf8");
    const publish = workflow
      .split("- name: Publish with provenance")[1]
      ?.split("\n  publish-desktop:")[0];
    expect(publish).toContain('if [[ "${package_version}" == *-* ]]; then');
    expect(publish).toContain('publish_tag="beta"');
    expect(publish).toContain('publish_tag="latest"');
    expect(publish).toContain('--provenance --tag "${publish_tag}"');
  });

  it("uses the root package manager configuration for every desktop CI job", () => {
    const rootPackage = JSON.parse(readFileSync("package.json", "utf8")) as {
      packageManager: string;
    };
    const desktopPackage = JSON.parse(readFileSync("desktop/package.json", "utf8")) as {
      packageManager: string;
    };
    expect(desktopPackage.packageManager).toBe(rootPackage.packageManager);

    for (const [workflowPath, expectedJobs] of [
      [".github/workflows/desktop-quality.yml", 5],
      [".github/workflows/desktop-webview.yml", 1],
      [".github/workflows/release.yml", 1],
    ] as const) {
      const workflow = readFileSync(workflowPath, "utf8");
      expect(workflow.match(/run_install: false/gu)).toHaveLength(expectedJobs);
      expect(workflow).not.toContain("package_json_file: desktop/package.json");
      expect(workflow).toContain("node-version-file: .node-version");
    }
  });
});
