import { renderToStaticMarkup } from "react-dom/server";
import type { PropsWithChildren, SelectHTMLAttributes } from "react";
import { expect, it } from "vitest";
import { AcpConfigOptions } from "./acp-config-options.js";

const Field = ({
  label,
  description,
  children,
}: PropsWithChildren<{ label: string; description?: string }>) => (
  <label>
    {label}
    {description}
    <span>{children}</span>
  </label>
);
const Select = (props: SelectHTMLAttributes<HTMLSelectElement>) => <select {...props} />;

it("只呈现ACP公布的布尔与分组选项，忽略未知类型及无效字段", () => {
  const markup = renderToStaticMarkup(
    <AcpConfigOptions
      Field={Field}
      Select={Select}
      onChange={() => undefined}
      options={[
        {
          id: "model",
          name: "模型",
          description: "当前模型",
          type: "select",
          currentValue: "a",
          options: [
            {
              group: "gateway",
              name: "供应商",
              options: [
                { value: "a", name: "A" },
                { value: "b", name: "B" },
              ],
            },
          ],
        },
        { id: "mode", name: "模式", type: "boolean", currentValue: false },
        { id: "future", name: "未知控件", type: "slider", currentValue: 5 },
        { id: "invalid", name: "损坏配置", type: "boolean", currentValue: "false" },
      ]}
    />,
  );
  expect(markup).toContain('aria-label="模型"');
  expect(markup).toContain('<optgroup label="供应商">');
  expect(markup).toContain('value="a" selected=""');
  expect(markup).toContain('aria-label="模式"');
  expect(markup).not.toContain("未知控件");
  expect(markup).not.toContain("损坏配置");
});

it("分组思考档位显示原始值，同名的回复详细程度仍按界面语言显示", () => {
  const markup = renderToStaticMarkup(
    <AcpConfigOptions
      language="zh-CN"
      Field={Field}
      Select={Select}
      onChange={() => undefined}
      options={[
        {
          id: "agent-effort",
          category: "thought_level",
          name: "Thinking",
          type: "select",
          currentValue: "xhigh",
          options: [
            {
              group: "levels",
              name: "Levels",
              options: [
                { value: "high", name: "High" },
                { value: "xhigh", name: "Extra high" },
              ],
            },
          ],
        },
        {
          id: "verbosity",
          name: "Verbosity",
          type: "select",
          currentValue: "high",
          options: [{ value: "high", name: "High" }],
        },
      ]}
    />,
  );
  expect(markup).toContain('value="high">high</option>');
  expect(markup).toContain('value="xhigh" selected="">xhigh</option>');
  expect(markup).toContain('value="high" selected="">高</option>');
});

it("当前值已不在可选列表时仍展示原值，不假装选择第一项", () => {
  const markup = renderToStaticMarkup(
    <AcpConfigOptions
      Field={Field}
      Select={Select}
      onChange={() => undefined}
      options={[
        {
          id: "model",
          name: "模型",
          type: "select",
          currentValue: "retired",
          options: [{ value: "new", name: "新模型" }],
        },
      ]}
    />,
  );
  expect(markup).toContain('value="retired" selected="">retired</option>');
  expect(markup).not.toContain('value="new" selected');
});

it("Antigravity 区分执行模式和工具审批，保留两个配置的原始值", () => {
  const markup = renderToStaticMarkup(
    <AcpConfigOptions
      engine="acp-antigravity-acp"
      language="zh-CN"
      Field={Field}
      Select={Select}
      onChange={() => undefined}
      options={[
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "accept-edits",
          options: [{ value: "accept-edits", name: "Accept edits" }],
        },
        {
          id: "_codexly_antigravity_approval",
          name: "Approval policy",
          category: "permission",
          type: "select",
          currentValue: "never",
          options: [{ value: "never", name: "No approval required" }],
        },
      ]}
    />,
  );
  expect(markup).toContain('aria-label="执行模式"');
  expect(markup).toContain('aria-label="工具审批"');
  expect(markup).toContain("决定 Antigravity 如何规划、编辑和执行命令。");
  expect(markup).toContain("决定 Codexly 是逐次询问，还是自动批准 Antigravity 发来的工具请求。");
  expect(markup).toContain('value="accept-edits" selected="">自动接受编辑</option>');
  expect(markup).toContain('value="never" selected="">无需审批</option>');
});
