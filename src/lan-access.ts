/** Windows 环境变量名不区分大小写，复制成普通对象后仍需过滤所有拼写。 */
export function withoutLanPassword(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(environment).filter(([key]) => key.toUpperCase() !== "CODEXLY_LAN_PASSWORD"),
  );
}
