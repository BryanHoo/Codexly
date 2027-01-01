import { createConversationDisplayPreferenceStore } from "@codexly/frontend-core/conversation-display-preferences";

import { getDevicePreferenceStorage } from "@codexly/frontend-core/device-preferences";

// 桌面偏好镜像在入口装配，模块预加载不能提前绑定浏览器存储。
export const conversationDisplayPreferences = createConversationDisplayPreferenceStore(
  {
    getItem: (key) => getDevicePreferenceStorage().getItem(key),
    setItem: (key, value) => {
      getDevicePreferenceStorage().setItem(key, value);
    },
  },
  "codexly:conversation-display:v1",
);
