import { describe, expect, it, vi } from "vitest";
import { withSerializableRetry } from "@/lib/transaction-retry";

describe("withSerializableRetry", () => {
  it("retries P2034 and returns the successful result", async () => {
    const operation = vi.fn().mockRejectedValueOnce({ code: "P2034" }).mockResolvedValue("ok");
    await expect(withSerializableRetry(operation)).resolves.toBe("ok");
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it("does not retry unrelated errors", async () => {
    const error = { code: "P2002" };
    const operation = vi.fn().mockRejectedValue(error);
    await expect(withSerializableRetry(operation)).rejects.toBe(error);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("propagates P2034 after three attempts", async () => {
    const error = { code: "P2034" };
    const operation = vi.fn().mockRejectedValue(error);
    await expect(withSerializableRetry(operation)).rejects.toBe(error);
    expect(operation).toHaveBeenCalledTimes(3);
  });
});
