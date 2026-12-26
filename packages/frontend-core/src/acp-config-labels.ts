import type { AcpConfigOption, AgentEngine } from "@codexly/protocol";
import { isAcpThinkingOption } from "./acp-config-visibility.js";

/** 仅翻译已知的协议展示文案，模型名、扩展名称及所有原始 ID/值保持不变。 */
const chinese: Record<string, string> = {
  "collaboration mode": "协作模式",
  manual: "每次询问",
  effort: "推理强度",
  "workspace access": "工作区访问",
  workspace: "工作区访问",
  "auto review": "自动审核",
  "fast mode": "快速模式",
  ultra: "超高",
  model: "模型",
  "model selection": "模型",
  "select model": "选择模型",
  "reasoning effort": "推理强度",
  "reasoning level": "推理强度",
  reasoning: "推理强度",
  "thought level": "推理强度",
  thinking: "思考强度",
  "thinking level": "思考强度",
  "session mode": "权限模式",
  mode: "权限模式",
  "permission mode": "权限模式",
  "approval policy": "审批策略",
  "ask every time": "逐次审批",
  "no approval required": "无需审批",
  "sandbox mode": "沙箱模式",
  "web search": "联网搜索",
  verbosity: "回复详细程度",
  "model verbosity": "回复详细程度",
  "context size": "上下文大小",
  "context window": "上下文窗口",
  low: "低",
  medium: "中",
  high: "高",
  minimal: "最低",
  xhigh: "极高",
  "extra high": "极高",
  "very high": "极高",
  max: "最高",
  none: "无",
  off: "关闭",
  on: "开启",
  default: "默认",
  "agent default": "Agent 默认",
  auto: "自动",
  automatic: "自动",
  "read only": "只读",
  "read-only": "只读",
  "workspace write": "允许修改工作区",
  "workspace-write": "允许修改工作区",
  "full access": "完全访问",
  "danger-full-access": "完全访问",
  ask: "询问",
  "ask before edits": "修改前询问",
  code: "编程",
  plan: "计划",
  normal: "常规",
  "accept edits": "自动接受编辑",
  acceptEdits: "自动接受编辑",
  "bypass permissions": "跳过权限检查",
  bypasspermissions: "跳过权限检查",
  dontask: "不再询问",
  "on-request": "按请求审批",
  "on request": "按请求审批",
  untrusted: "仅信任操作",
  never: "从不",
  enabled: "已开启",
  disabled: "已关闭",
  cached: "缓存",
  live: "实时",
  concise: "简洁",
  balanced: "均衡",
  detailed: "详细",
  "controls how the agent requests permission": "设置 Agent 请求权限的方式",
  "select the model to use": "选择使用的模型",
  "select the model for this session": "选择此会话使用的模型",
  "controls how much reasoning the model performs": "设置模型的推理强度",
  "controls the reasoning effort of the model": "设置模型的推理强度",
};
export function acpConfigLabel(text: string, language?: string): string {
  if (language !== "zh-CN") return text;
  return chinese[text.trim().toLowerCase()] ?? text;
}

export function acpConfigChoiceLabel(
  option: AcpConfigOption,
  { value, name }: { value: string; name: string },
  language?: string,
): string {
  const defaultLabel = language === "zh-CN" ? "默认" : "Default";
  // 思考档位按协议值展示，兼容未声明分类的旧配置。其他字段也可能使用 High 等同名选项。
  if (isAcpThinkingOption(option) || option.id === "reasoning" || option.id === "effort") {
    return value || name || defaultLabel;
  }
  if (!name.trim()) return defaultLabel;
  if (option.category === "model" || option.id === "model") return name;
  return acpConfigLabel(name, language);
}

export function acpConfigDescription(
  text: string | null | undefined,
  language?: string,
): string | undefined {
  if (!text) return;
  const translated = acpConfigLabel(text, language);
  // 未知描述保留在协议内；中文设置不混入未翻译的大段英语说明。
  return language === "zh-CN" && translated === text && !/[\u3400-\u9fff]/u.test(text)
    ? undefined
    : translated;
}

/** Antigravity 原生模式和宿主审批是两层设置。统一入口文案，也覆盖旧缓存中的原始选项。 */
export function acpConfigField(option: AcpConfigOption, engine?: AgentEngine, language?: string) {
  if (engine === "acp-antigravity-acp") {
    const chinese = language === "zh-CN";
    if (option.category === "mode") {
      return {
        label: chinese ? "执行模式" : "Execution mode",
        description: chinese
          ? "决定 Antigravity 如何规划、编辑和执行命令。"
          : "Controls how Antigravity plans, edits files, and runs commands.",
      };
    }
    if (option.id === "_codexly_antigravity_approval") {
      return {
        label: chinese ? "工具审批" : "Tool approvals",
        description: chinese
          ? "决定 Codexly 是逐次询问，还是自动批准 Antigravity 发来的工具请求。"
          : "Choose whether Codexly asks you or automatically approves tool requests from Antigravity.",
      };
    }
  }
  return {
    label: acpConfigLabel(option.name, language),
    description: acpConfigDescription(option.description, language),
  };
}
