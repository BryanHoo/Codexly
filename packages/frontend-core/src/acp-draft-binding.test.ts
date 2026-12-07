import { expect, it, vi } from "vitest";
import { bindAcpDraft } from "./acp-draft-binding.js";
import type { AcpConfigPreview, AcpConfigPreviewRequest } from "@codexly/protocol";

const preview: AcpConfigPreview = {
  values: { enabled: false },
  configOptions: [{ id: "enabled", name: "开关", type: "boolean", currentValue: false }],
};
it("预览失败后显式重试，恢复成功前不能发送", async () => {
  const f = fixture();
  f.read.mockRejectedValueOnce(new Error("认证暂时不可用"));
  const binding = f.create();
  await vi.waitFor(() => {
    expect(binding.getSnapshot().isPending).toBe(false);
  });
  expect(binding.getSnapshot().error?.message).toBe("认证暂时不可用");
  expect(await binding.reload()).toBe(true);
  expect(binding.getSnapshot().error).toBeNull();
  binding.dispose();
});
it("模型变更失败后重试同一选择，成功后按该模型提交", async () => {
  const f = fixture();
  const binding = f.create();
  await vi.waitFor(() => {
    expect(binding.getSnapshot().isPending).toBe(false);
  });
  const model = "codefree/DeepSeek-V4.1-Flash-1017";
  f.read.mockRejectedValueOnce(new Error("网络中断"));
  expect(await binding.setConfig("model", model)).toBe(false);
  f.read.mockResolvedValueOnce({ configOptions: [], values: { model } });
  expect(await binding.reload()).toBe(true);
  expect(f.read).toHaveBeenLastCalledWith(
    { values: preview.values, change: { configId: "model", value: model } },
    expect.any(AbortSignal),
  );
  const execute = vi.fn(() => Promise.resolve("ok"));
  await binding.submit(execute);
  expect(execute).toHaveBeenCalledWith({ model });
  binding.dispose();
});
function fixture(allowDefaultSubmit = false) {
  const read = vi.fn((_input: AcpConfigPreviewRequest, _signal: AbortSignal) =>
    Promise.resolve(preview),
  );
  const create = () => bindAcpDraft({ allowDefaultSubmit, preview: read, onChange: vi.fn() });
  return { create, read };
}

it("冷启动首发使用宿主默认配置，迟到的预览不会释放发送锁", async () => {
  const f = fixture(true);
  const pendingPreview = Promise.withResolvers<AcpConfigPreview>();
  const pendingSend = Promise.withResolvers<string>();
  f.read.mockReturnValueOnce(pendingPreview.promise);
  const binding = f.create();
  const send = vi.fn(() => pendingSend.promise);
  const first = binding.submit(send);
  expect(send).toHaveBeenCalledWith({});
  pendingPreview.resolve(preview);
  await vi.waitFor(() => {
    expect(binding.getSnapshot().preview).toEqual(preview);
  });
  await expect(binding.submit(send)).rejects.toThrow();
  expect(send).toHaveBeenCalledOnce();
  pendingSend.resolve("ok");
  await expect(first).resolves.toBe("ok");
  expect(binding.getSnapshot().canSubmit).toBe(true);
  binding.dispose();
});
it("首次协商之前禁止发送，单项变化与发送共用同步锁且保留 false", async () => {
  const f = fixture();
  let resolve!: (value: AcpConfigPreview) => void;
  f.read.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const binding = f.create();
  const send = vi.fn(() => Promise.resolve("ok"));
  await expect(binding.submit(send)).rejects.toThrow();
  resolve(preview);
  await vi.waitFor(() => {
    expect(binding.getSnapshot().isPending).toBe(false);
  });
  f.read.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const setting = binding.setConfig("enabled", true);
  await expect(binding.submit(send)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  resolve({ ...preview, values: { enabled: true } });
  await setting;
  await binding.submit(send);
  expect(send).toHaveBeenCalledWith({ enabled: true });
  binding.dispose();
});
it("提交失败后释放发送锁并保留当前配置", async () => {
  const f = fixture();
  const binding = f.create();
  await vi.waitFor(() => {
    expect(binding.getSnapshot().canSubmit).toBe(true);
  });
  const unknown = Object.assign(new Error("结果未知"), { code: "SUBMISSION_OUTCOME_UNKNOWN" });
  const send = vi.fn().mockRejectedValueOnce(unknown).mockResolvedValueOnce("ok");
  await expect(binding.submit(send)).rejects.toBe(unknown);
  expect(binding.getSnapshot()).toMatchObject({ isSubmitting: false, canSubmit: true });
  await expect(binding.submit(send)).resolves.toBe("ok");
  expect(send.mock.calls).toEqual([[preview.values], [preview.values]]);
  binding.dispose();
});

it("卸载会取消预览并忽略迟到的配置", async () => {
  const f = fixture();
  const binding = f.create();
  await vi.waitFor(() => {
    expect(binding.getSnapshot().canSubmit).toBe(true);
  });
  const pending = Promise.withResolvers<AcpConfigPreview>();
  f.read.mockReturnValueOnce(pending.promise);
  const setting = binding.setConfig("enabled", true);
  const signal = f.read.mock.calls.at(-1)?.[1];
  binding.dispose();
  pending.resolve({ ...preview, values: { enabled: true } });
  await expect(setting).resolves.toBe(false);
  expect(signal?.aborted).toBe(true);
  expect(binding.getSnapshot().preview).toEqual(preview);
});
