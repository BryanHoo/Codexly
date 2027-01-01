import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "../../../shared/components/core/tooltip.js";
import { CustomBackgroundGallery } from "@codexly/workbench/views/custom-background-gallery";
import "@codexly/workbench/i18n";
import "@codexly/workbench/settings-background";

describe("CustomBackgroundGallery", () => {
  it("renders uploaded images as selectable thumbnails with delete actions", () => {
    const markup = renderToStaticMarkup(
      <TooltipProvider>
        <CustomBackgroundGallery
          customImages={[
            {
              blob: new Blob(["first"], { type: "image/png" }),
              createdAt: 1,
              id: "first",
              name: "first.png",
            },
            {
              blob: new Blob(["second"], { type: "image/jpeg" }),
              createdAt: 2,
              id: "second",
              name: "second.jpg",
            },
          ]}
          disabled={false}
          onCustomFilesAdd={vi.fn()}
          onCustomImageRemove={vi.fn()}
          onCustomImageSelect={vi.fn()}
          onPreferenceChange={vi.fn()}
          preference={{
            blurPercentage: 0,
            mode: "custom",
            overlayOpacity: 60,
            selectedCustomImageId: "second",
          }}
        />
      </TooltipProvider>,
    );

    expect(markup).toContain('aria-label="自定义背景图片"');
    expect(markup).toContain('aria-label="使用 first.png 作为工作台背景"');
    expect(markup).toContain('aria-label="删除 first.png"');
    expect(markup).toMatch(/aria-label="使用 second\.jpg 作为工作台背景" aria-pressed="true"/u);
    expect(markup.match(/class="wallpaper-tile"/gu)).toHaveLength(2);
    expect(markup).toContain("multiple");
  });
});
