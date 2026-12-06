const testFunctions = new Set(["test", "it", "describe", "suite"]);
const runners = new Set(["vitest", "@playwright/test", "node:test", "bun:test"]);
const realWaits = new Set(["sleep", "waitForTimeout"]);
const frameWaits = new Set(["requestAnimationFrame", "setTimeout", "setInterval", "setImmediate"]);
const manualRenderImports = new Set([
  "vitest-browser-react",
  "vitest-browser-react/pure",
  "react-dom/client",
]);
const renderHelper = /(?:^|\/)render-component(?:\.[cm]?[jt]sx?)?$/u;

function member(node) {
  return node.computed ? node.property.value : node.property.name;
}

function name(node) {
  return node.type === "Identifier"
    ? node.name
    : node.type === "MemberExpression"
      ? member(node)
      : undefined;
}

function hasAncestor(node, predicate) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (predicate(parent)) return true;
  }
  return false;
}

function waitsOnCallback(node) {
  return hasAncestor(
    node,
    (parent) => parent.type === "NewExpression" && parent.callee.name === "Promise",
  );
}

export const testingRules = {
  "no-test-waits": {
    create(_context, report) {
      const waits = new Set(realWaits);
      return {
        ImportDeclaration(node) {
          if (!/^(?:node:)?timers\/promises$/u.test(node.source.value)) return;
          for (const specifier of node.specifiers) {
            if (frameWaits.has(specifier.imported?.name ?? specifier.imported?.value))
              waits.add(specifier.local.name);
          }
        },
        CallExpression(node) {
          const method = name(node.callee);
          const event = node.arguments[0]?.value;
          const deferredTimer = frameWaits.has(method) && waitsOnCallback(node);
          const animationEvent =
            (method === "addEventListener" || method === "waitForEvent") &&
            /^(?:transition|animation)end$/iu.test(event ?? "") &&
            (method === "waitForEvent" || waitsOnCallback(node));
          if (waits.has(method) || deferredTimer || animationEvent) {
            report({
              node,
              message: "等待明确的状态、事件或使用假时钟，避免固定延时及帧/过渡等待。",
            });
          }
        },
        NewExpression(node) {
          if (node.callee.name === "Promise" && frameWaits.has(node.arguments[0]?.name)) {
            report({
              node,
              message: "测试应等待明确的状态或事件，避免将计时器作为 Promise 执行器。",
            });
          }
        },
        AwaitExpression(node) {
          // 遍历数据时可以逐项等待操作。while / do…while 和无退出条件的 for 用于轮询时应改为等待事件。
          if (
            hasAncestor(
              node,
              (parent) =>
                parent.type === "WhileStatement" ||
                parent.type === "DoWhileStatement" ||
                (parent.type === "ForStatement" &&
                  (!parent.test || parent.update?.type !== "UpdateExpression")),
            )
          ) {
            report({ node, message: "测试应等待可观察的状态或事件，避免手写轮询循环。" });
          }
        },
      };
    },
  },
  "no-untracked-skip": {
    create(context, report) {
      const names = new Set(testFunctions);
      const namespaces = new Set();
      return {
        ImportDeclaration(node) {
          if (!runners.has(node.source.value)) return;
          for (const specifier of node.specifiers) {
            if (specifier.type === "ImportNamespaceSpecifier") namespaces.add(specifier.local.name);
            if (testFunctions.has(specifier.imported?.name ?? specifier.imported?.value))
              names.add(specifier.local.name);
          }
        },
        MemberExpression(node) {
          const method = member(node);
          if (!["skip", "skipIf", "runIf", "fixme", "todo"].includes(method)) return;
          let root = node.object;
          while (root.type === "MemberExpression" || root.type === "CallExpression") {
            if (
              root.type === "MemberExpression" &&
              namespaces.has(root.object.name) &&
              testFunctions.has(member(root))
            )
              break;
            root = root.type === "MemberExpression" ? root.object : root.callee;
          }
          if (root.type !== "MemberExpression" && !names.has(root.name)) return;
          // Playwright 条件跳过可在调用内说明平台能力差异，隔离失败用例必须关联工单。
          const args = node.parent?.type === "CallExpression" ? node.parent.arguments : [];
          if (
            method === "skip" &&
            args.length === 2 &&
            args[0]?.type !== "Literal" &&
            typeof args[1]?.value === "string" &&
            args[1].value.trim() &&
            context.filename.includes(".spec.")
          )
            return;
          const lines = context.sourceCode.lines;
          const previous = lines[node.loc.start.line - 2] ?? "";
          if (/^\s*\/\/\s*quarantine:\s*(?:#\d+|https?:\/\/\S+)\s+\S/u.test(previous)) return;
          report({
            node,
            message: "跳过用例时请在上一行添加 // quarantine: #工单编号 原因。",
          });
        },
      };
    },
  },
  "require-disposable-render": {
    create(_context, report) {
      const renders = new Set();
      return {
        ImportDeclaration(node) {
          const source = node.source.value;
          if (manualRenderImports.has(source)) {
            for (const specifier of node.specifiers) {
              const imported = specifier.imported?.name ?? specifier.imported?.value;
              if (
                imported === "render" ||
                imported === "createRoot" ||
                imported === "hydrateRoot" ||
                specifier.type === "ImportNamespaceSpecifier"
              ) {
                report({
                  node: specifier,
                  message: "请使用项目 render-component，并通过 await using 持有渲染资源。",
                });
              }
            }
          }
          if (!renderHelper.test(source)) return;
          for (const specifier of node.specifiers) {
            if ((specifier.imported?.name ?? specifier.imported?.value) === "render")
              renders.add(specifier.local.name);
          }
        },
        CallExpression(node) {
          if (!renders.has(node.callee.name)) return;
          const awaited = node.parent;
          const declaration = awaited?.type === "AwaitExpression" ? awaited.parent : undefined;
          if (
            declaration?.type === "VariableDeclarator" &&
            declaration.parent?.kind === "await using"
          )
            return;
          report({
            node,
            message: "请使用 await using screen = await render(...)，让当前测试作用域释放组件。",
          });
        },
      };
    },
  },
};
