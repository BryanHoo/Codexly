import { describe, expect, it, vi } from "vitest";

import { createComposerDraftScope, createComposerDraftStore } from "./composer-drafts.js";

describe("ComposerDraftStore", () => {
  it("keeps editor drafts isolated by task scope", () => {
    const store = createComposerDraftStore();
    const firstScope = createComposerDraftScope("codexly", "task-1");
    const secondScope = createComposerDraftScope("codexly", "task-2");

    store.update(firstScope, (draft) => ({
      ...draft,
      content: [{ text: "稍后执行测试", type: "text" }],
    }));

    expect(store.read(firstScope).content).toEqual([{ text: "稍后执行测试", type: "text" }]);
    expect(store.read(secondScope).content).toEqual([]);
  });

  it("restores legacy host references without trusting stored preview locations", () => {
    const scope = createComposerDraftScope("p", "t");
    const attachment = {
      id: "image",
      kind: "image",
      name: "file.png",
      size: 42,
      mediaType: "image/png",
    };
    const raw = {
      content: [{ type: "text", text: "未发送" }],
      attachments: [{ attachment, source: "host", previewUrl: "https://example.invalid/old" }],
    };
    const storage = {
      getItem: (key: string) => (key.startsWith("codeagent:") ? JSON.stringify(raw) : null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    };
    const client = {
      getProjectAttachmentUrl: (projectId: string, id: string) => `/${projectId}/${id}`,
    };
    const store = createComposerDraftStore(
      storage,
      "codeagent:composer-draft:v1:",
      undefined,
      client,
    );
    expect(store.read(scope).attachments[0]).toMatchObject({ previewUrl: "/p/image", attachment });
    expect(store.read(scope).content).toEqual(raw.content);
    attachment.size = -1;
    expect(
      createComposerDraftStore(storage, "codeagent:composer-draft:v1:", undefined, client).read(
        scope,
      ).attachments,
    ).toEqual([]);
  });
  it("keeps the current edit even when preference writes fail", () => {
    const onError = vi.fn();
    const store = createComposerDraftStore(
      {
        getItem: () => null,
        setItem: () => {
          throw new Error("quota");
        },
        removeItem: vi.fn(),
      },
      undefined,
      onError,
    );
    const scope = createComposerDraftScope("p", "t");
    const draft = { attachments: [], content: [{ type: "text" as const, text: "会话中的编辑" }] };
    store.update(scope, () => draft);
    expect(onError).toHaveBeenCalledOnce();
    expect(store.read(scope)).toEqual(draft);
  });
  it("persists editor drafts across store recreation", () => {
    const scope = createComposerDraftScope("codexly", "task-1");
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      removeItem: (key: string) => void values.delete(key),
      setItem: (key: string, value: string) => void values.set(key, value),
    };
    const firstStore = createComposerDraftStore(storage);
    firstStore.update(scope, (draft) => ({
      ...draft,
      content: [{ text: "仅保留在当前 Store", type: "text" }],
    }));

    expect(createComposerDraftStore(storage).read(scope).content).toEqual([
      { text: "仅保留在当前 Store", type: "text" },
    ]);

    firstStore.clear(scope);
    expect(createComposerDraftStore(storage).read(scope).content).toEqual([]);
  });
});
