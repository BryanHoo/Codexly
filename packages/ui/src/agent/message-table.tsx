import type { ExtraProps } from "streamdown";
import { writeClipboardText } from "@codexly/frontend-core/clipboard";
import { Check, Copy, EllipsisVertical, Minimize2, MoveHorizontal, X } from "lucide-react";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../core/dropdown-menu.js";
import { TooltipLabel } from "../core/tooltip.js";
import { observeResize } from "../core/observe-resize.js";
import { useAgentTranslation } from "./locale.js";

// 表格节点的位置相对于当前解析块。保留原文引用，点击复制时再截取，避免流式更新时遍历 DOM。
export const MarkdownSource = createContext("");

type TableProps = ComponentProps<"table"> & ExtraProps;

export function MessageTable({ node, ...props }: TableProps) {
  const { t } = useAgentTranslation();
  const source = useContext(MarkdownSource);
  const start = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  const anchor = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [feedback, setFeedback] = useState<"copied" | "failed" | null>(null);

  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => {
      setFeedback(null);
    }, 1800);
    return () => {
      clearTimeout(timer);
    };
  }, [feedback]);

  useLayoutEffect(() => {
    const wrapper = anchor.current;
    const viewport = wrapper?.closest('[data-slot="message-scroller-viewport"]');
    if (!expanded || !wrapper || !viewport) return;
    // 只在展开时监听分屏和窗口变化，始终以未加宽的正文为基准，避免反复测量自身。
    const sync = () => {
      const bounds = wrapper.getBoundingClientRect();
      const gutter = viewport.clientWidth >= 640 ? 24 : 12;
      const width = viewport.clientWidth - 2 * gutter;
      const left = viewport.getBoundingClientRect().left + viewport.clientLeft + gutter;
      wrapper.style.setProperty(
        "--table-width",
        width > bounds.width ? `${String(width)}px` : "100%",
      );
      wrapper.style.setProperty(
        "--table-left",
        width > bounds.width ? `${String(left - bounds.left)}px` : "0px",
      );
    };
    sync();
    const stop = observeResize([wrapper, viewport], sync);
    return () => {
      stop();
      wrapper.style.removeProperty("--table-width");
      wrapper.style.removeProperty("--table-left");
    };
  }, [expanded]);

  async function copy() {
    if (start === undefined || end === undefined) return;
    try {
      // 引用块首行的 > 位于节点起点之前，后续行仍带引用前缀，复制为独立表格时需去掉。
      const markdown = source.slice(start, end);
      await writeClipboardText(
        node?.position?.start.column === 1
          ? markdown
          : markdown.replace(/^[ \t]*(?:>[ \t]*)+/gmu, ""),
      );
      setFeedback("copied");
    } catch {
      setFeedback("failed");
    }
  }

  const status =
    feedback === "copied"
      ? t("agentComponents.tableCopied")
      : feedback === "failed"
        ? t("agentComponents.tableCopyFailed")
        : "";
  const Icon = feedback === "copied" ? Check : feedback === "failed" ? X : EllipsisVertical;
  return (
    <div ref={anchor} className="message-table">
      <div className="message-table-card" data-expanded={expanded}>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <TooltipLabel tip={status || t("agentComponents.tableActions")}>
              <button
                type="button"
                className="message-table-actions"
                data-feedback={feedback}
                aria-label={t("agentComponents.tableActions")}
              >
                <Icon aria-hidden="true" className="size-3" />
              </button>
            </TooltipLabel>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={6}>
            <DropdownMenuItem
              disabled={start === undefined || end === undefined}
              onSelect={() => void copy()}
            >
              <Copy />
              {t("agentComponents.copyTableAsMarkdown")}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                setExpanded(!expanded);
              }}
            >
              {expanded ? <Minimize2 /> : <MoveHorizontal />}
              {t(
                expanded
                  ? "agentComponents.restoreTableWidth"
                  : "agentComponents.maximizeTableWidth",
              )}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="sr-only" role="status">
          {status}
        </span>
        <div className="message-table-scroll">
          <table {...props} data-streamdown="table" />
        </div>
      </div>
    </div>
  );
}
