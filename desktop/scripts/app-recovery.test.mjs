import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "vite";

void test("桌面入口保留恢复页样式且不触发 Tauri 的样式 nonce 注入", async () => {
  // 使用真实入口和构建插件，仅跳过应用脚本，避免为 HTML 回归测试打包整个工作台。
  const { output } = await build({
    root: fileURLToPath(new URL("../", import.meta.url)),
    build: { write: false },
    logLevel: "silent",
    plugins: [{
      name: "stub-app-entry",
      enforce: "pre",
      load: (id) => id.endsWith("/src/main.tsx") ? "export {}" : null,
    }],
  });
  const html = output.find((file) => file.fileName === "index.html").source;
  assert.match(html, /id="app-recovery"/u);
  // style-src 含 nonce 时，Diff 的 grid-row 行内样式会失效，所有行叠在一起。
  assert.doesNotMatch(html, /<style\b/iu);
  const css = output.find((file) => file.fileName.endsWith(".css") && file.source.includes("#app-recovery"));
  assert.ok(css && html.includes(`href="/${css.fileName}"`));
});
