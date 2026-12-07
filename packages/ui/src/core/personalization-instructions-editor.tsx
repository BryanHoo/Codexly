import { SettingsActions } from "./settings-group.js";
import { useRef, useState, type ReactNode, type TextareaHTMLAttributes } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  MAX_ACP_GLOBAL_INSTRUCTIONS_LENGTH,
  type AgentInstructionsTargets,
  type ApplicationPreferences,
  type SaveAgentInstructions,
} from "@codexly/protocol/application-preferences";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./dialog.js";
import { Button } from "./button.js";
import { toast } from "./notifications.js";

/** 两种引擎共用全宽指令编辑区；读取、冲突处理和保存由各自页面管理。 */
export function PersonalizationInstructionsEditor({
  id,
  label,
  description,
  beforeEditor,
  children,
  ...inputProps
}: Readonly<{
  id: string;
  label: string;
  description: ReactNode;
  beforeEditor?: ReactNode;
  children?: ReactNode;
}> &
  Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "id" | "children" | "className">) {
  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <label className="text-body font-semibold" htmlFor={id}>
            {label}
          </label>
          <p id={`${id}-description`} className="mt-1 text-body-small text-muted-foreground">
            {description}
          </p>
        </div>
      </div>
      {beforeEditor}
      <textarea
        {...inputProps}
        id={id}
        aria-describedby={`${id}-description`}
        className="min-h-56 w-full resize-y rounded-control border border-separator bg-panel p-3 text-body-small focus:shadow-focus focus:outline-none"
        spellCheck={false}
      />
      {children}
    </div>
  );
}

interface AgentInstructionsClient {
  getAgentInstructionsTargets?: () => Promise<AgentInstructionsTargets>;
  saveAgentInstructions?: (input: SaveAgentInstructions) => Promise<ApplicationPreferences>;
}

/** 草稿仅属于编辑器。只有确认对话框的提交动作能写入应用偏好和 Agent 文件。 */
export function AcpGlobalInstructionsSettings({
  language,
  label,
  content,
  failed,
  onRetry,
  client,
}: Readonly<{
  language: "zh-CN" | "en";
  label: string;
  content: string | undefined;
  failed: boolean;
  onRetry: () => void;
  client: AgentInstructionsClient;
}>) {
  const chinese = language === "zh-CN";
  const cache = useQueryClient();
  const [draft, setDraft] = useState<string>();
  const [targets, setTargets] = useState<AgentInstructionsTargets>();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failedOperation, setFailedOperation] = useState(false);
  const saveButton = useRef<HTMLButtonElement>(null);
  const value = draft ?? content ?? "";
  const clearing = !value.trim();
  const files = clearing ? targets?.files.filter((file) => file.exists) : targets?.files;
  const unavailable =
    content === undefined ||
    failed ||
    !client.getAgentInstructionsTargets ||
    !client.saveAgentInstructions;
  async function preview() {
    if (!client.getAgentInstructionsTargets || loading || saving) return;
    setOpen(true);
    setLoading(true);
    setFailedOperation(false);
    setTargets(undefined);
    try {
      setTargets(await client.getAgentInstructionsTargets());
    } catch {
      setFailedOperation(true);
      toast.error(
        chinese
          ? "无法读取 Agent 的全局指令文件。"
          : "Could not read the agents’ instruction files.",
      );
    } finally {
      setLoading(false);
    }
  }
  async function confirm() {
    if (!targets || !client.saveAgentInstructions || saving) return;
    setSaving(true);
    setFailedOperation(false);
    try {
      await cache.cancelQueries({ queryKey: ["application-preferences"], exact: true });
      const settings = await client.saveAgentInstructions({
        content: value,
        version: targets.version,
      });
      // 保存成功后由双端订阅的应用偏好接管正文，继续编辑时以服务端内容为基准。
      cache.setQueryData(["application-preferences"], { settings });
      setDraft(undefined);
      setOpen(false);
      toast.success(chinese ? "全局指令已保存" : "Global instructions saved", {
        id: "global-instructions-save",
      });
    } catch {
      setTargets(undefined);
      setFailedOperation(true);
      toast.error(
        chinese
          ? "保存失败。请重新检查目标文件后确认。"
          : "Save failed. Check the target files again before confirming.",
      );
    } finally {
      setSaving(false);
    }
  }
  return (
    <section id="settings-panel-global-instructions">
      <PersonalizationInstructionsEditor
        id="acp-global-instructions"
        label={label}
        description={
          chinese
            ? "保存后，已启用且支持同步的 Agent 会加载 CodeAgent 管理的区块。文件中自行编写的指令会保留。"
            : "Enabled agents with file sync load the CodeAgent-managed block. Your own instructions in those files are preserved."
        }
        disabled={unavailable || saving}
        value={value}
        maxLength={MAX_ACP_GLOBAL_INSTRUCTIONS_LENGTH}
        onChange={(event) => {
          setDraft(event.target.value);
        }}
      >
        {failed ? (
          <div role="alert" className="text-body-small text-danger">
            {chinese ? "读取全局指令失败。" : "Could not load global instructions."}
          </div>
        ) : null}
        <SettingsActions>
          {draft !== undefined && draft !== (content ?? "") ? (
            <Button
              type="button"
              variant="ghost"
              disabled={loading || saving}
              onClick={() => {
                setDraft(undefined);
              }}
            >
              {chinese ? "取消" : "Cancel"}
            </Button>
          ) : null}
          {failed ? (
            <Button type="button" variant="ghost" onClick={onRetry}>
              {chinese ? "重试" : "Retry"}
            </Button>
          ) : null}
          <Button
            type="button"
            ref={saveButton}
            disabled={unavailable || loading || saving}
            onClick={() => {
              void preview();
            }}
          >
            {chinese ? "保存" : "Save"}
          </Button>
        </SettingsActions>
      </PersonalizationInstructionsEditor>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!saving) setOpen(next);
        }}
      >
        <DialogContent
          closeLabel={chinese ? "关闭" : "Close"}
          closeDisabled={saving}
          finalFocus={saveButton}
          className="flex max-h-[min(36rem,calc(100dvh-2rem))] flex-col overflow-hidden"
        >
          <DialogHeader>
            <DialogTitle>
              {chinese ? "确认保存全局指令" : "Confirm global instructions"}
            </DialogTitle>
            <DialogDescription>
              {clearing
                ? chinese
                  ? "确认后仅移除下列文件中的 CodeAgent 区块。"
                  : "Confirm to remove only the CodeAgent-managed blocks from the files below."
                : chinese
                  ? "确认后同步下列文件中的 CodeAgent 区块，缺失的文件会创建。"
                  : "Confirm to sync the CodeAgent-managed blocks below. Missing files will be created."}
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 space-y-3 overflow-y-auto">
            {loading ? (
              <p role="status">{chinese ? "正在检查指令文件…" : "Checking instruction files…"}</p>
            ) : null}
            {files?.length ? (
              <ul className="space-y-2 text-body-small">
                {files.map((file) => (
                  <li key={file.path}>
                    <p className="font-medium">
                      {file.agents.join("、")} ·{" "}
                      {clearing
                        ? chinese
                          ? "移除区块（如有）"
                          : "Remove block if present"
                        : file.exists
                          ? chinese
                            ? "同步区块"
                            : "Sync block"
                          : chinese
                            ? "创建文件"
                            : "Create file"}
                    </p>
                    <code className="wrap-anywhere text-label text-muted-foreground">
                      {file.path}
                    </code>
                  </li>
                ))}
              </ul>
            ) : targets ? (
              <p className="text-body-small">
                {chinese
                  ? "当前没有可同步的文件，本次只保存应用内的指令。"
                  : "There are no files to sync. This will save the instructions in CodeAgent."}
              </p>
            ) : null}
            {targets?.unsupported.length ? (
              <p className="text-body-small text-muted-foreground">
                {chinese ? "尚无文件同步配置" : "File sync unavailable"} ·{" "}
                {targets.unsupported.join("、")}
              </p>
            ) : null}
          </div>
          <SettingsActions>
            <Button
              type="button"
              variant="ghost"
              disabled={saving}
              onClick={() => {
                setOpen(false);
              }}
            >
              {chinese ? "取消" : "Cancel"}
            </Button>
            {failedOperation ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  void preview();
                }}
              >
                {chinese ? "重试" : "Retry"}
              </Button>
            ) : null}
            <Button
              type="button"
              disabled={!targets || saving}
              onClick={() => {
                void confirm();
              }}
            >
              {chinese ? "确认保存" : "Confirm save"}
            </Button>
          </SettingsActions>
        </DialogContent>
      </Dialog>
    </section>
  );
}
