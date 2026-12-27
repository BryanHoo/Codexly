import { recordApplicationError } from "@codexly/frontend-core/application-diagnostics";
import { recordFrontendDiagnostic } from "./diagnostics.js";
import { invoke } from "./native-invoke.js";

export function openExternalUrl(url: string): Promise<void> {
  return invoke("open_external_url", { url });
}

// 共享组件的普通新窗口链接也要交给系统浏览器。业务组件已处理的点击不能重复打开。
export function handleExternalLink(event: MouseEvent): void {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey) return;
  const link = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
  if (!link?.href || link.hasAttribute("download")) return;
  const target = link.getAttribute("target") ?? document.querySelector("base[target]")?.getAttribute("target");
  if (target !== "_blank" && !event.ctrlKey && !event.shiftKey) return;
  if (link.protocol === "mailto:" || link.protocol === "tel:") event.preventDefault();
  if (link.protocol !== "https:" && link.protocol !== "http:") return;
  event.preventDefault();
  void openExternalUrl(link.href).catch((error: unknown) => {
    recordApplicationError(recordFrontendDiagnostic, "external_url_open_failed", error);
  });
}
