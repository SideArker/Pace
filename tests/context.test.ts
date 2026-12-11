import { fixtureRunner, acpRoute } from "./acp-fixture.js";
import { contextKey } from "../src/core/context.js";
import { expect, it } from "vitest";
import { contextPercent, measuredContext } from "../src/core/context.js";
import { contextLabel } from "../src/components/ComposerFrame.js";
import { newSession } from "../src/core/sessions.js";

it("uses the ACP occupied-context measurement independently of billed tokens", async () => {
  const result = await fixtureRunner().run('Inspect', process.cwd(), acpRoute, undefined, () => {});
  expect(result.context).toEqual({ tokens: 33, windowTokens: 1000, model: 'same-model' });
  expect(contextPercent(result.context)).toBe(3);
});

it("shows unknown when either measured value is unavailable or the selected model changes", () => {
  const session = newSession(process.cwd(), "manual");
  session.threadId = "thread-1";
  session.route = { agent: "codex", backend: "acp", model: "gpt-6-sol", effort: "high" };
  session.contextByThread = { [contextKey(session.route, "thread-1")]: { tokens: 130, windowTokens: 250, model: "gpt-6-sol" } };
  expect(measuredContext(session)?.tokens).toBe(130);
  expect(contextLabel(session)).toBe("◕ Context 52%");
  session.route = { agent: "codex", backend: "acp", model: "gpt-6-luna", effort: "low" };
  expect(contextLabel(session)).toBe("○ Context ?");
  session.threadId = "thread-2";
  expect(contextLabel(session)).toBe("○ Context ?");
});
