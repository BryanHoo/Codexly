// 左栏快捷入口只需读取断点，首屏无需因此加载工作台右栏及其偏好。
export const sidebarOverlayQuery = "(max-width: 760px)";
export const inspectorOverlayQuery = "(max-width: 1100px)";

const mobileWorkspaceQuery = `${sidebarOverlayQuery}, (hover: none) and (pointer: coarse)`;

export function subscribeMobileWorkspace(listener: () => void) {
  const query = window.matchMedia(mobileWorkspaceQuery);
  query.addEventListener("change", listener);
  return () => {
    query.removeEventListener("change", listener);
  };
}

export const getMobileWorkspace = () => window.matchMedia(mobileWorkspaceQuery).matches;
export const getServerMobileWorkspace = () => false;
