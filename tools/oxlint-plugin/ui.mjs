const accessibleTitle = new Set(["embed", "frame", "iframe", "math", "object"]);
const atoms = new Set(["Button", "Input", "Textarea", "Switch", "Checkbox", "SelectTrigger"]);
const nativeTitleControls = new Set([
  ...atoms,
  "PromptInputButton",
  "Suggestion",
  "MessageScrollerButton",
  "Tabs.Trigger",
  "FileTreeName",
  "FileChange",
]);
const classComposers = new Set(["cn", "clsx", "classNames", "cva", "twMerge", "cx"]);
const styleOverride =
  /^(?:(?:h|min-h|max-h|size|p[xytrblse]?|rounded)(?:-|$)|(?:ring|outline)(?:-|$)|shadow-focus$|\[(?:height|min-height|max-height|padding[^:]*|border-radius|outline[^:]*|box-shadow):)/u;
const stateVariant =
  /(?:^|[^\w])(?:focus(?:-visible|-within)?|selected|checked|pressed)(?=$|[^\w])/u;
const ringWidth = /^ring(?:-(?:[1-9]\d*|\[[^\]]+\]|\(length:[^)]+\)))?$/u;

function jsxName(node) {
  if (node.type === "JSXIdentifier") return node.name;
  if (node.type === "JSXMemberExpression") return `${jsxName(node.object)}.${node.property.name}`;
  return "";
}

function attribute(node, name) {
  return node.attributes.find((attr) => attr.type === "JSXAttribute" && attr.name.name === name);
}

function matchesStatic(node, readLeaf, join, choose) {
  switch (node?.type) {
    case "JSXExpressionContainer":
      return matchesStatic(node.expression, readLeaf, join, choose);
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
      return matchesStatic(node.expression, readLeaf, join, choose);
    case "Literal":
      return typeof node.value === "string" ? node.value : "";
    case "JSXText":
      return node.value.replace(/\s*\r?\n\s*/gu, " ");
    case "TemplateLiteral":
      return node.quasis.map((part) => part.value.cooked ?? part.value.raw).join(join);
    case "JSXElement":
    case "JSXFragment":
      return node.children.map((child) => matchesStatic(child, readLeaf, join, choose)).join(join);
    case "ConditionalExpression":
      return choose(
        matchesStatic(node.consequent, readLeaf, join, choose),
        matchesStatic(node.alternate, readLeaf, join, choose),
      );
    case "LogicalExpression":
      return node.operator === "&&"
        ? choose("", matchesStatic(node.right, readLeaf, join, choose))
        : choose(
            matchesStatic(node.left, readLeaf, join, choose),
            matchesStatic(node.right, readLeaf, join, choose),
          );
    case "BinaryExpression":
      return node.operator === "+"
        ? matchesStatic(node.left, readLeaf, join, choose) +
            matchesStatic(node.right, readLeaf, join, choose)
        : "";
    default:
      return readLeaf(node);
  }
}

function descriptionCost(text) {
  const compact = text.trim().replace(/[^\S\r\n]+/gu, " ");
  const han = [...compact.matchAll(/\p{Script=Han}/gu)].length;
  return han / 80 + ([...compact].length - han) / 200;
}

function descriptionText(node) {
  return matchesStatic(
    node,
    () => "",
    "",
    (a, b) => (descriptionCost(a) >= descriptionCost(b) ? a : b),
  );
}

function classText(node, bindings, alternatives = true) {
  return matchesStatic(
    node,
    (value) => {
      if (value?.type === "Identifier") return bindings.get(value.name) ?? "";
      if (value?.type === "CallExpression" && classComposers.has(value.callee.name)) {
        return value.arguments
          .map((argument) => classText(argument, bindings, alternatives))
          .join(" ");
      }
      if (value?.type === "ArrayExpression") {
        return value.elements
          .map((element) => classText(element, bindings, alternatives))
          .join(" ");
      }
      if (value?.type === "ObjectExpression") {
        return value.properties
          .filter((property) => alternatives || property.value?.value === true)
          .map((property) => property.key?.name ?? classText(property.key, bindings, alternatives))
          .join(" ");
      }
      if (value?.type === "ArrowFunctionExpression")
        return classText(value.body, bindings, alternatives);
      return "";
    },
    " ",
    (a, b) => (alternatives ? `${a} ${b}` : ""),
  );
}

function parseClass(token) {
  // 任意值及 data 选择器中的冒号属于当前段，只有括号外的冒号才分隔变体。
  const variants = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < token.length; index++) {
    const character = token[index];
    if (character === "[" || character === "(") depth++;
    else if (character === "]" || character === ")") depth--;
    else if (character === ":" && depth === 0) {
      variants.push(token.slice(start, index));
      start = index + 1;
    }
  }
  return { variants, utility: token.slice(start).replace(/^!|!$/gu, ""), token };
}

function classes(text) {
  return text.split(/\s+/u).filter(Boolean).map(parseClass);
}

function trackedImports(exports, isSource) {
  const names = new Map();
  return {
    names,
    visit(node) {
      if (!isSource(node.source.value)) return;
      for (const specifier of node.specifiers) {
        if (specifier.type === "ImportNamespaceSpecifier") {
          for (const name of exports) names.set(`${specifier.local.name}.${name}`, name);
        } else if (specifier.type === "ImportSpecifier") {
          const name = specifier.imported.name ?? specifier.imported.value;
          if (exports.has(name)) names.set(specifier.local.name, name);
        }
      }
    },
  };
}

function isUiImport(source) {
  return (
    /^@codexly\/ui(?:\/|$)|(?:^|\/)(?:shared\/components\/core|core)\//u.test(source) ||
    /^\.\/(?:button|input|textarea|switch|checkbox|select)(?:\.js)?$/u.test(source)
  );
}

export const uiRules = {
  "no-native-title-tooltip": {
    create(_context, report) {
      const imports = trackedImports(nativeTitleControls, isUiImport);
      return {
        ImportDeclaration: imports.visit,
        JSXOpeningElement(node) {
          const name = jsxName(node.name);
          const title = attribute(node, "title");
          const native = !name.includes(".") && /^[a-z]/u.test(name) && !accessibleTitle.has(name);
          if (title && (native || nativeTitleControls.has(name) || imports.names.has(name))) {
            report({ node: title, message: "悬停提示请使用 @codexly/ui/core/tooltip。" });
          }
        },
      };
    },
  },
  "no-sparkles-icon": {
    create(_context, report) {
      const namespaces = new Set();
      const isSparkle = (name) => /sparkle|^auto_awesome(?:_|$)/iu.test(name);
      const check = (node, name) => {
        if (typeof name === "string" && isSparkle(name)) {
          report({ node, message: "请选择表达具体操作或状态的图标。" });
        }
      };
      function checkExport(node) {
        if (
          !/^(?:lucide(?:-react)?|@tabler\/icons(?:-react)?)(?:\/|$)/u.test(
            node.source?.value ?? "",
          )
        )
          return;
        check(node.source, node.source.value.split("/").at(-1));
        for (const specifier of node.specifiers ?? []) {
          const imported = specifier.imported ?? specifier.local;
          if (specifier.type === "ImportNamespaceSpecifier") namespaces.add(specifier.local.name);
          else check(specifier, imported?.name ?? imported?.value);
        }
      }
      return {
        ImportDeclaration: checkExport,
        ExportNamedDeclaration: checkExport,
        MemberExpression(node) {
          if (namespaces.has(node.object.name))
            check(node, node.computed ? node.property.value : node.property.name);
        },
        JSXMemberExpression(node) {
          if (namespaces.has(node.object.name)) check(node, node.property.name);
        },
      };
    },
  },
  "max-settings-description-length": {
    create(context, report) {
      const check = (node, value) => {
        const description = descriptionText(value).trim();
        if (descriptionCost(description) > 1 || description.split(/\r?\n/u).length > 2) {
          report({
            node,
            message:
              "设置说明最多两行，英文不超过 200 字符，中文不超过 80 字；混合文案按比例计算。",
          });
        }
      };
      return {
        JSXOpeningElement(node) {
          if (!/^Settings(?:Row|Field|Group)$/u.test(jsxName(node.name))) return;
          const description = attribute(node, "description");
          if (description) check(description, description.value);
        },
        Property(node) {
          // 设置页说明多由 i18n 字典提供，直接在文案定义处检查。
          if (
            !/\/i18n\/(?:locales\/[^/]+\/)?settings(?:[-\w]*)\.[jt]s$/u.test(
              context.filename.replaceAll("\\", "/"),
            )
          )
            return;
          if (/description$/iu.test(node.key.name ?? node.key.value ?? ""))
            check(node.value, node.value);
        },
      };
    },
  },
  "no-atomic-style-overrides": {
    create(_context, report) {
      const imports = trackedImports(atoms, isUiImport);
      const bindings = new Map();
      return {
        VariableDeclarator(node) {
          if (node.parent.kind === "const" && node.id.type === "Identifier") {
            const text = classText(node.init, bindings);
            if (text) bindings.set(node.id.name, text);
          }
        },
        ImportDeclaration: imports.visit,
        JSXOpeningElement(node) {
          const atom = imports.names.get(jsxName(node.name));
          if (!atom) return;
          const className = attribute(node, "className");
          const offending = classes(classText(className?.value, bindings)).find(({ utility }) =>
            styleOverride.test(utility),
          );
          if (offending) {
            report({
              node: className,
              message: `${atom} 的尺寸、圆角、内边距和焦点样式由共享组件管理，请使用公共属性（${offending.token}）。`,
            });
          }
        },
      };
    },
  },
  "no-outset-state-indicators": {
    create(_context, report) {
      const bindings = new Map();
      const stableBindings = new Map();
      const check = (node, text, stableText) => {
        const tokens = classes(text);
        const guaranteed = classes(stableText);
        for (const token of tokens) {
          const { variants, utility } = token;
          const covers = (other) => other.variants.every((variant) => variants.includes(variant));
          const width = /^outline-(?:(\d+)|\[(?:length:)?(\d+(?:\.\d+)?)px\])$/u.exec(utility);
          const outlineWidth = Number(width?.[1] ?? width?.[2]);
          const outward = /^(?:outline-offset-(?!0$)|\[outline-offset:[1-9])/u.test(utility);
          const unsafeRing =
            ringWidth.test(utility) &&
            !guaranteed.some((other) => other.utility === "ring-inset" && covers(other));
          const unsafeOutline =
            outlineWidth > 2 &&
            !guaranteed.some(
              (other) =>
                Number(/^-outline-offset-(\d+)$/u.exec(other.utility)?.[1]) >= outlineWidth &&
                covers(other),
            );
          if (outward || (stateVariant.test(variants.join(":")) && (unsafeRing || unsafeOutline))) {
            report({
              node,
              message: `${token.token} 可能被滚动容器裁剪，请使用内收焦点环或向内偏移的描边。`,
            });
            return;
          }
        }
      };
      const checkValue = (node, value) =>
        check(node, classText(value, bindings), classText(value, stableBindings, false));
      return {
        VariableDeclarator(node) {
          if (node.parent.kind !== "const" || node.id.type !== "Identifier") return;
          const text = classText(node.init, bindings);
          const stableText = classText(node.init, stableBindings, false);
          if (text) bindings.set(node.id.name, text);
          if (stableText) stableBindings.set(node.id.name, stableText);
        },
        JSXAttribute(node) {
          if (node.name.name === "className") checkValue(node, node.value);
        },
        CallExpression(node) {
          if (!classComposers.has(node.callee.name)) return;
          // JSX 上的 className 已整体检查，保留同一组 class 中的 ring-inset。
          for (let parent = node.parent; parent; parent = parent.parent) {
            if (
              parent.type === "JSXAttribute" ||
              (parent.type === "CallExpression" && classComposers.has(parent.callee.name))
            )
              return;
            if (parent.type.endsWith("Declaration") || parent.type.endsWith("Statement")) break;
          }
          checkValue(node, node);
        },
      };
    },
  },
};
