import { expect, it } from "vitest";
import { hostFilePath, joinHostPath } from "./host-path.js";

it.each([
  ["/repo", "~/Downloads/report.md", "~/Downloads/report.md"],
  ["/repo", "../out/report.md", "/repo/../out/report.md"],
  ["D:\\repo", "C:\\out\\report.md", "C:\\out\\report.md"],
  ["D:\\repo", "out/report.md", "D:\\repo\\out\\report.md"],
  [undefined, "report.md", null],
])("复制文件引用时只给相对路径补上已知的任务目录 %s %s", (root, path, expected) => {
  expect(hostFilePath(root, path)).toBe(expected);
});

it.each([
  ["/srv/project\\", "docs/a.txt", "/srv/project\\/docs/a.txt"],
  ["/srv/project", "docs/a\\b.txt", "/srv/project/docs/a\\b.txt"],
  ["C:\\work/project", "docs/a.txt", "C:\\work/project\\docs\\a.txt"],
  ["C:\\", "docs/a.txt", "C:\\docs\\a.txt"],
  ["\\\\host\\share", "docs/a.txt", "\\\\host\\share\\docs\\a.txt"],
  ["/", "docs/a.txt", "/docs/a.txt"],
])("两端以宿主根目录 %s 拼接路径，不依赖浏览器系统", (rootPath, path, expected) => {
  expect(joinHostPath(rootPath, path)).toBe(expected);
});
