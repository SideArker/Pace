import { expect, it } from "vitest";
import { isolatedAcp } from "../scripts/smoke-isolation.js";

it("does not fall back to an unisolated ACP process", async () => {
  await expect(isolatedAcp("/tmp/pace-smoke-workspace", "/tmp/pace-smoke-profile")).rejects.toThrow();
});
