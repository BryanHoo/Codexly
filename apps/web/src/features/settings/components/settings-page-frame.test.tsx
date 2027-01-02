import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SettingsPageFrame } from "@codexly/workbench/views/settings-page-frame";
import { changeAppLanguage } from "@codexly/workbench/i18n";

describe("SettingsPageFrame", () => {
  it("展示设置弹窗、搜索与分组导航，并保留局域网入口", async () => {
    await changeAppLanguage("zh-CN");
    const markup = renderToStaticMarkup(
      <SettingsPageFrame
        activeSection="appearance"
        accessMode="lan"
        onBack={vi.fn()}
        onSectionChange={vi.fn()}
      >
        <p>内容</p>
      </SettingsPageFrame>,
    );
    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('type="search"');
    expect(markup).toContain('aria-label="关闭"');
    expect(markup).toContain("ACP");
    expect(markup).toContain("局域网访问");
    expect(markup).not.toContain("Web 访问");
    expect(markup).toContain('aria-current="page"');
  });

  it.each(["desktop", "local", "proxy"] as const)(
    "只给本机管理入口显示 Web 访问设置 (%s)",
    async (mode) => {
      await changeAppLanguage("zh-CN");
      const markup = renderToStaticMarkup(
        <SettingsPageFrame
          activeSection="appearance"
          accessMode={mode}
          onBack={vi.fn()}
          onSectionChange={vi.fn()}
        >
          <p>内容</p>
        </SettingsPageFrame>,
      );
      expect(markup.includes("Web 访问")).toBe(mode !== "proxy");
      expect(markup).not.toContain("局域网访问");
    },
  );

  it("仅显示 ACP 统一入口，并将 Git 配置保留在公共菜单", async () => {
    await changeAppLanguage("zh-CN");
    const markup = renderToStaticMarkup(
      <SettingsPageFrame activeSection="appearance" onBack={vi.fn()} onSectionChange={vi.fn()}>
        <p>内容</p>
      </SettingsPageFrame>,
    );
    expect(markup).toContain('aria-label="智能体"');
    expect(markup).toContain("ACP");
    expect(markup).toContain("辅助生成");
    expect(markup).not.toContain('aria-label="Codex"');
    for (const label of ["模型服务", "智能体配置", "个性化"]) expect(markup).not.toContain(label);
  });
});
