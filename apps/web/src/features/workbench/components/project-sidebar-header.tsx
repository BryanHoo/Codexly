import type { ReactNode } from "react";
import { ProductBrand as SharedProductBrand } from "@codexly/ui/core/product-brand";
import {
  productLogoPreference,
  productNamePreference,
} from "../../settings/product-name-preference.js";
import { PanelLeftClose, Search } from "lucide-react";

import { useTranslation } from "../../../i18n/i18n.js";
import { Button } from "../../../shared/components/core/button.js";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../shared/components/core/tooltip.js";

type ProjectSidebarHeaderProps = Readonly<{
  children?: ReactNode;
  onClose: () => void;
  onSearch: () => void;
}>;

export function ProjectSidebarHeader({ children, onClose, onSearch }: ProjectSidebarHeaderProps) {
  const { t } = useTranslation("workbench");

  return (
    <div className="flex h-workbench-header min-w-0 items-center gap-1.5 px-3">
      <ProductBrand />
      {/* 功能图标固定在搜索左侧，导航链接由调用方保留原有项目上下文。 */}
      {children}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-keyshortcuts="Meta+F Control+F"
            aria-label={t("globalSearch.title")}
            className="text-muted-foreground hover:text-foreground"
            onClick={onSearch}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <Search className="size-3.5" aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{t("globalSearch.title")}</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-label={t("sidebar.close")}
            className="text-muted-foreground hover:text-foreground min-workbench:hidden"
            onClick={onClose}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <PanelLeftClose className="size-3.5" aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{t("sidebar.close")}</TooltipContent>
      </Tooltip>
    </div>
  );
}

export function ProductBrand() {
  return (
    <SharedProductBrand preference={productNamePreference} logoPreference={productLogoPreference} />
  );
}
