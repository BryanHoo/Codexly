import { createHash } from "node:crypto";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import baseline from "./baseline.json" with { type: "json" };
import { noRawResizeObserver } from "./no-raw-resize-observer.mjs";
import { testingRules } from "./testing.mjs";
import { uiRules } from "./ui.mjs";

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));

export default {
  meta: { name: "codexly" },
  rules: Object.fromEntries(
    Object.entries({
      ...uiRules,
      ...testingRules,
      "no-raw-resize-observer": noRawResizeObserver,
    }).map(([name, rule]) => [
      name,
      {
        create(context) {
          const path = relative(projectRoot, resolve(context.filename)).replaceAll("\\", "/");
          const existing = baseline[path]?.[name];
          if (!existing) return rule.create(context, (diagnostic) => context.report(diagnostic));

          // 只沿用既有源码片段及其出现次数。同文件重复新增、改写或复制到其他文件都会重新报错。
          const remaining = new Map(Object.entries(existing));
          return rule.create(context, (diagnostic) => {
            const source = context.sourceCode.getText(diagnostic.node);
            const hash = createHash("sha256").update(source).digest("hex").slice(0, 16);
            const count = remaining.get(hash) ?? 0;
            if (count > 0) remaining.set(hash, count - 1);
            else context.report(diagnostic);
          });
        },
      },
    ]),
  ),
};
