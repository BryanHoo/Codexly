import type { AgentCapabilities } from "@codexly/protocol";

export function shouldEnableWorkbenchSkills(
  capabilities: Pick<AgentCapabilities, "skills" | "runtime"> | undefined,
  temporary: boolean,
): boolean {
  // 旧服务会为临时会话返回用户级技能。ACP 临时会话直接读取智能体命令，不请求项目专属接口。
  return capabilities?.skills.list === true && (!temporary || capabilities.runtime !== "acp");
}
