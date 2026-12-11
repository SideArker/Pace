import { expect, it, vi } from "vitest";
import { configureRouting } from "../src/components/app/routing-commands.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";
import { newSession } from "../src/core/sessions.js";

it("accepts transport-free model identities and keeps the legacy command spelling working", async () => {
  const session = newSession('/tmp', 'manual');
  const saveRouting = vi.fn().mockResolvedValue(session);
  const add = vi.fn();
  const options = {
    config: { ...structuredClone(DEFAULT_CONFIG), models: ['codex', 'agy'].map(agent => ({ agent, backend: 'acp', model: 'same-name', efforts: [] })) },
    session, saveRouting, add,
  } as unknown as Parameters<typeof configureRouting>[2];
  await configureRouting('/manual', ['same-name'], options);
  expect(add).toHaveBeenLastCalledWith('error', 'Ambiguous model. Choose codex/same-name, agy/same-name.');
  expect(saveRouting).not.toHaveBeenCalled();
  for (const name of ['agy/same-name', 'agy/acp/same-name']) {
    await configureRouting('/manual', [name], options);
    expect(saveRouting).toHaveBeenLastCalledWith(session, { agent: 'agy', backend: 'acp', model: 'same-name', effort: undefined });
  }
});
