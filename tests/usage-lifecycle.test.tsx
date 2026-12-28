import React from "react";
import { stripVTControlCharacters } from "node:util";
import { render, renderToString } from "ink";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveUsageLayout, UsageBar } from "../src/components/UsageBar.js";
import { useUsage } from "../src/components/app/useUsage.js";
import * as usage from "../src/integrations/usage.js";
import type { AcpAgent } from "../src/integrations/acp-process.js";

class Sink extends Writable {
  isTTY = true;
  columns = 80;
  rows = 24;
  override _write(_chunk: Buffer, _enc: BufferEncoding, done: () => void) {
    done();
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("usage lifecycle and compact rendering", () => {
  it("publishes fast provider independently while slow provider is pending, queues trailing refresh, and keeps readings across project change", async () => {
    let resolveAgy!: (value: usage.AgentUsage[]) => void;
    let resolveCodex2!: () => void;
    let codexCalls = 0;
    let agyCalls = 0;
    const snapshots: Array<usage.AgentUsage[] | undefined> = [];
    let triggerRefresh!: () => void;
    let rerenderWithProject!: (project: string) => void;

    vi.spyOn(usage, "readInstalledUsage").mockImplementation((_project, _signal, options) => {
      const agent = options?.agents?.[0] as AcpAgent;
      if (agent === "codex") {
        codexCalls += 1;
        const callNum = codexCalls;
        const reading: usage.AgentUsage = {
          agent: "codex",
          limits: { primary: { usedPercent: callNum * 10, windowDurationMins: 300 } },
        };
        if (callNum === 1) {
          return new Promise<usage.AgentUsage[]>(resolve => {
            setTimeout(() => {
              options?.onReading?.("codex", reading, { installed: true });
              resolve([reading]);
            }, 15);
          });
        }
        if (callNum === 2) {
          return new Promise<usage.AgentUsage[]>(resolve => {
            resolveCodex2 = () => {
              options?.onReading?.("codex", reading, { installed: true });
              resolve([reading]);
            };
          });
        }
        options?.onReading?.("codex", reading, { installed: true });
        return Promise.resolve([reading]);
      }
      agyCalls += 1;
      return new Promise<usage.AgentUsage[]>(resolve => {
        resolveAgy = value => {
          options?.onReading?.("agy", value[0], { installed: true });
          resolve(value);
        };
      });
    });

    function Harness({ project }: { project: string }) {
      const state = useUsage(project);
      snapshots.push(state.usageProviders);
      triggerRefresh = state.refreshUsage;
      return null;
    }

    const app = render(<Harness project="/repo-a" />, {
      stdin: Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} }),
      stdout: new Sink(),
      stderr: new PassThrough(),
      patchConsole: false,
    });
    rerenderWithProject = (project: string) => app.rerender(<Harness project={project} />);

    // Codex settles independently while AGY is still pending
    await vi.waitFor(() => {
      expect(snapshots.some(s => s?.length === 1 && s[0]?.agent === "codex" && s[0]?.limits?.primary?.usedPercent === 10)).toBe(true);
    });

    // Project switch starts Codex call #2; existing Codex reading (10) must NOT be wiped to undefined while in-flight
    rerenderWithProject("/repo-b");
    await app.waitUntilRenderFlush();
    const afterSwitch = snapshots.at(-1);
    expect(afterSwitch?.some(item => item.agent === "codex" && item.limits?.primary?.usedPercent === 10)).toBe(true);

    // Triggering refresh again while Codex call #2 is in-flight queues one trailing refresh (#3)
    triggerRefresh();
    resolveCodex2();
    await vi.waitFor(() => {
      expect(snapshots.some(s => s?.some(item => item.agent === "codex" && item.limits?.primary?.usedPercent === 30))).toBe(true);
    });

    // Resolve AGY; both providers now appear
    resolveAgy([{ agent: "agy", limits: { primary: { usedPercent: 30, windowDurationMins: 300 } } }]);
    await vi.waitFor(() => {
      expect(snapshots.at(-1)?.some(item => item.agent === "agy" && item.limits?.primary?.usedPercent === 30)).toBe(true);
    });
    expect(agyCalls).toBeGreaterThanOrEqual(1);
    expect(codexCalls).toBe(3);
    app.unmount();
  });

  it("renders zero blank rows within a group and one blank row between groups when space permits, with exact estimatedRows parity", () => {
    const providers: usage.AgentUsage[] = [
      {
        agent: "codex",
        limits: {
          windows: [
            { usedPercent: 20, windowDurationMins: 300 },
            { usedPercent: 40, windowDurationMins: 10080 },
          ],
        },
      },
      {
        agent: "agy",
        limits: {
          windows: [
            { usedPercent: 10, windowDurationMins: 300 },
            { usedPercent: 30, windowDurationMins: 10080 },
          ],
        },
      },
    ];

    const roomyLayout = resolveUsageLayout(providers, { width: 52, height: 12 });
    expect(roomyLayout.groupGap).toBe(1);
    const roomyText = stripVTControlCharacters(renderToString(<UsageBar providers={providers} width={52} height={12} />, { columns: 52 }));
    const roomyLines = roomyText.trimEnd().split("\n");
    expect(roomyLines).toHaveLength(roomyLayout.estimatedRows);

    const codex5hIdx = roomyLines.findIndex(line => line.includes("[5h]"));
    const codex7dIdx = roomyLines.findIndex(line => line.includes("[7d]"));
    expect(codex7dIdx - codex5hIdx).toBe(1); // adjacent rows inside same group

    const agyHeaderIdx = roomyLines.findIndex(line => line.includes("Agy Usage"));
    expect(agyHeaderIdx - codex7dIdx).toBe(2); // 1 blank row between groups

    // Tight height collapses inter-group gap to 0 while keeping all 4 bars visible
    const tightLayout = resolveUsageLayout(providers, { width: 52, height: 8 });
    expect(tightLayout.groupGap).toBe(0);
    expect(tightLayout.shownBars).toBe(4);
    const tightText = stripVTControlCharacters(renderToString(<UsageBar providers={providers} width={52} height={8} />, { columns: 52 }));
    const tightLines = tightText.trimEnd().split("\n");
    expect(tightLines).toHaveLength(tightLayout.estimatedRows);
    expect(tightLines).toHaveLength(8);
  });

  it("performs one bounded retry when worker limit is reached", async () => {
    let calls = 0;
    const snapshots: Array<usage.AgentUsage[] | undefined> = [];
    vi.spyOn(usage, "readInstalledUsage").mockImplementation((_project, _signal, options) => {
      const agent = options?.agents?.[0] as AcpAgent;
      if (agent !== "codex") {
        options?.onReading?.(agent, undefined, { installed: false });
        return Promise.resolve([]);
      }
      calls += 1;
      if (calls === 1) {
        const busyReading: usage.AgentUsage = { agent: "codex", error: "Usage busy; retrying…" };
        options?.onReading?.("codex", busyReading, { installed: true, workerBusy: true });
        return Promise.resolve([busyReading]);
      }
      const okReading: usage.AgentUsage = {
        agent: "codex",
        limits: { primary: { usedPercent: 15, windowDurationMins: 300 } },
      };
      options?.onReading?.("codex", okReading, { installed: true });
      return Promise.resolve([okReading]);
    });

    function Harness() {
      snapshots.push(useUsage("/repo").usageProviders);
      return null;
    }

    const app = render(<Harness />, {
      stdin: Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} }),
      stdout: new Sink(),
      stderr: new PassThrough(),
      patchConsole: false,
    });

    await vi.waitFor(() => {
      expect(snapshots.some(s => s?.some(item => item.agent === "codex" && item.limits?.primary?.usedPercent === 15))).toBe(true);
    }, { timeout: 3000 });
    expect(calls).toBe(2);
    app.unmount();
  });
});
