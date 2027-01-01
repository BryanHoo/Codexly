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

test("无发送身份时附件和技能允许重排，不能漏掉重复项或混入其他值", () => {
  // 穷举两个值组成的零至三项序列，用各值出现次数作为独立判定。
  const variants: string[][] = [[]];
  for (const values of variants) {
    if (values.length < 3) variants.push([...values, "a"], [...values, "b"]);
  }
  for (const expected of variants) {
    for (const actual of variants) {
      const matches =
        expected.length === actual.length &&
        expected.filter((v) => v === "a").length === actual.filter((v) => v === "a").length;
      const attachments = actual.map((id) => ({ id }));
      const skills = actual.map((name) => ({ name }));
      expect(
        hasPromptDeliveryFinished([], [{ ...item, attachments }], "running", {
          ...prompt,
          attachmentIds: expected,
        }),
      ).toBe(matches);
      expect(
        hasPromptDeliveryFinished([], [{ ...item, skills }], "running", {
          ...prompt,
          skillNames: expected,
        }),
      ).toBe(matches);
    }
  }
});

test("旧消息与其他发送的主 ID 或别名均不能确认本次投递，终态始终结束等待", () => {
  const messageId = acpSteeringMessageId("turn", "direct", "send-1");
  const otherId = acpSteeringMessageId("turn", "queue", "send-1");
  const delivery = { ...prompt, messageId };
  const image = { ...item, attachments: [{ id: "history-image" }] };
  for (const status of [undefined, "running", "completed", "failed", "interrupted"] as const) {
    const finished = status !== undefined && status !== "running";
    expect(hasPromptDeliveryFinished([], [], status, delivery)).toBe(finished);
    expect(hasPromptDeliveryFinished([], [item], status, delivery)).toBe(true);
    expect(hasPromptDeliveryFinished([], [image], status, delivery)).toBe(finished);
    for (const alias of [false, true]) {
      const identify = (id: string) => (alias ? { identityAliases: ["native", id] } : { id });
      const old = { ...item, ...identify("live") };
      const other = { ...item, ...identify(otherId) };
      const own = { ...image, ...identify(messageId) };
      expect(hasPromptDeliveryFinished(["live"], [old], status, prompt)).toBe(finished);
      expect(hasPromptDeliveryFinished([], [other], status, delivery)).toBe(finished);
      expect(hasPromptDeliveryFinished([], [own], status, delivery)).toBe(true);
      expect(hasPromptDeliveryFinished(["live"], [old, other, own], status, delivery)).toBe(true);
    }
  }
});
