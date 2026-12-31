import { expect, test } from "vitest";
import { acpSteeringMessageId } from "@codexly/protocol/acp-capabilities";
import { hasPromptDeliveryFinished } from "./prompt-delivery.js";

const prompt = { text: "继续检查", attachmentIds: ["file-a"], skillNames: ["review"] };
const item = {
  type: "message",
  role: "user",
  id: "new",
  text: prompt.text,
  attachments: [{ id: "file-a" }],
  skills: [{ name: "review" }],
};

test("附件和技能均对应本次输入时才确认发送", () => {
  expect(hasPromptDeliveryFinished([], [item], "running", prompt)).toBe(true);
  expect(
    hasPromptDeliveryFinished(
      [],
      [{ ...item, attachments: [{ id: "file-b" }] }],
      "running",
      prompt,
    ),
  ).toBe(false);
  expect(
    hasPromptDeliveryFinished([], [{ ...item, skills: [{ name: "other" }] }], "running", prompt),
  ).toBe(false);
});

test("旧消息别名不确认新发送，权威回合终态始终结束等待", () => {
  expect(
    hasPromptDeliveryFinished(
      ["live"],
      [{ ...item, identityAliases: ["live"] }],
      "running",
      prompt,
    ),
  ).toBe(false);
  expect(hasPromptDeliveryFinished([], [], undefined, prompt)).toBe(false);
  expect(hasPromptDeliveryFinished([], [], "completed", prompt)).toBe(true);
});

test("图文引导凭用户消息身份结束等待，历史图片 ID 可以与上传 ID 不同", () => {
  const messageId = acpSteeringMessageId("turn", "direct", "send-1");
  const delivery = { ...prompt, messageId, skillNames: [] };
  const message = { ...item, attachments: [{ id: "history-image" }], skills: [] };
  expect(hasPromptDeliveryFinished([], [message], "running", delivery)).toBe(false);
  expect(
    hasPromptDeliveryFinished(
      [],
      [{ ...item, id: acpSteeringMessageId("turn", "queue", "send-1"), skills: [] }],
      "running",
      delivery,
    ),
  ).toBe(false);
  expect(hasPromptDeliveryFinished([], [{ ...message, id: messageId }], "running", delivery)).toBe(
    true,
  );
  expect(
    hasPromptDeliveryFinished(
      [],
      [{ ...message, identityAliases: [messageId] }],
      "running",
      delivery,
    ),
  ).toBe(true);
});

test("同文引导换用历史 ID 后，其他发送的别名不能确认本次投递", () => {
  const messageId = acpSteeringMessageId("turn", "direct", "send-2");
  const otherId = acpSteeringMessageId("turn", "queue", "send-1");
  const delivery = { ...prompt, messageId };
  const history = { ...item, identityAliases: ["native", otherId] };
  expect(hasPromptDeliveryFinished([], [history], "running", delivery)).toBe(false);
  expect(hasPromptDeliveryFinished([], [history], "interrupted", delivery)).toBe(true);
  expect(hasPromptDeliveryFinished([], [item], "running", delivery)).toBe(true);
});
