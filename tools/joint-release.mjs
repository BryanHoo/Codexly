import { randomUUID } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { extractReleaseNotes } from "./extract-release-notes.mjs";

export function validateJointRelease(tag, webVersion, desktopVersion) {
  if (tag !== `v${webVersion}`) {
    throw new Error(`release tag ${tag} does not match web version ${webVersion}`);
  }
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(desktopVersion)) {
    throw new Error(`invalid desktop version ${desktopVersion}`);
  }
  if (desktopVersion !== webVersion) {
    throw new Error(`desktop version ${desktopVersion} does not match web version ${webVersion}`);
  }
  return { desktopVersion, webVersion };
}

export function formatJointReleaseNotes(desktopVersion, notes) {
  // GitHub 已显示 Release 标题，正文直接展示变更；隐藏标记供旧版桌面客户端读取。
  return `<!-- codeagent-version: ${desktopVersion} -->\n${notes.trim()}\n`;
}

async function main() {
  const [mode, argument] = process.argv.slice(2);
  const web = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const desktop = JSON.parse(
    await readFile(new URL("../desktop/package.json", import.meta.url), "utf8"),
  );
  const tag = process.env.RELEASE_TAG?.trim();
  const { webVersion, desktopVersion } = validateJointRelease(tag, web.version, desktop.version);
  const changelog = await readFile(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const notes = extractReleaseNotes(changelog, webVersion);

  if (mode === "--check") {
    if (process.env.GITHUB_OUTPUT) {
      // 各平台构建共用同一份正文，随机分隔符避免 Markdown 中的换行截断工作流输出。
      const delimiter = randomUUID();
      await appendFile(process.env.GITHUB_OUTPUT, `notes<<${delimiter}\n${notes}\n${delimiter}\n`);
    }
    process.stdout.write(`web=${webVersion} desktop=${desktopVersion}\n`);
    return;
  }
  if (mode !== "--notes" || !argument) {
    throw new Error("Usage: node tools/joint-release.mjs --check | --notes <output-path>");
  }
  // 两端共用根目录日志，发布正文只输出一次；保留版本标记以兼容旧版桌面客户端。
  await writeFile(argument, formatJointReleaseNotes(desktopVersion, notes));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
