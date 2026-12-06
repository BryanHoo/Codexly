const browserGlobals = new Set(["globalThis", "window", "self"]);

function isResizeObserver(node) {
  if (node.type === "Identifier") return node.name === "ResizeObserver";
  if (
    node.type !== "MemberExpression" ||
    node.object.type !== "Identifier" ||
    !browserGlobals.has(node.object.name)
  ) {
    return false;
  }
  const { property } = node;
  return node.computed
    ? property.type === "Literal" && property.value === "ResizeObserver"
    : property.type === "Identifier" && property.name === "ResizeObserver";
}

export const noRawResizeObserver = {
  create(_context, report) {
    return {
      NewExpression(node) {
        if (!isResizeObserver(node.callee)) return;
        report({
          node: node.callee,
          message:
            "Use observeResize from @codexly/ui/core/observe-resize to share the observer and commit React layout updates before paint.",
        });
      },
    };
  },
};
