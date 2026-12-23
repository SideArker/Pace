import React from "react";
import { PassThrough, Writable } from "node:stream";
import { render, Text } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveInteractiveMaxFps } from "../src/entrypoints/terminal-options.js";
import { supportsAnimation } from "../src/shared/colors.js";
import { AnimationTickProvider, useAnimationClock } from "../src/components/animation-tick.js";
import { BatchedStatic } from "../src/components/BatchedStatic.js";
import { createTranscriptViewportState, TranscriptViewport, type TranscriptViewportState } from "../src/ui/layouts/TranscriptViewport.js";
import type { Line } from "../src/components/Transcript.js";

class Sink extends Writable {
  isTTY = true;
  columns = 80;
  rows = 24;
  override _write(_chunk: Buffer, _enc: BufferEncoding, done: () => void) {
    done();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("P06.5 rendering, animation, and interaction boundedness", () => {
  it("defaults interactive maxFps to 60 and clamps PACE_MAX_FPS within 10..120", () => {
    expect(resolveInteractiveMaxFps({})).toBe(60);
    expect(resolveInteractiveMaxFps({ PACE_MAX_FPS: "25" })).toBe(25);
    expect(resolveInteractiveMaxFps({ PACE_MAX_FPS: "5" })).toBe(10);
    expect(resolveInteractiveMaxFps({ PACE_MAX_FPS: "240" })).toBe(120);
    expect(resolveInteractiveMaxFps({ PACE_MAX_FPS: "invalid" })).toBe(60);
  });

  it("disables animations under reduced-motion env flags", () => {
    const tty = { isTTY: true };
    expect(supportsAnimation(tty, { TERM: "xterm-256color" }, "default")).toBe(true);
    expect(supportsAnimation(tty, { TERM: "xterm-256color", PACE_REDUCED_MOTION: "1" }, "default")).toBe(false);
    expect(supportsAnimation(tty, { TERM: "xterm-256color", PACE_REDUCED_MOTION: "true" }, "default")).toBe(false);
    expect(supportsAnimation(tty, { TERM: "xterm-256color", REDUCE_MOTION: "1" }, "default")).toBe(false);
  });

  it("isolates animation clock ticks to leaf subscribers and stops timers when unsubscribed", async () => {
    let staticRenders = 0;
    let leafRenders = 0;
    let setEnabled!: (value: boolean) => void;

    function StaticSibling() {
      staticRenders += 1;
      return <Text>Static</Text>;
    }

    function AnimatedLeaf() {
      const [enabled, update] = React.useState(true);
      setEnabled = update;
      const clock = useAnimationClock(enabled);
      leafRenders += 1;
      return <Text>{clock.tick}</Text>;
    }

    const app = render(
      <AnimationTickProvider intervalMs={10}>
        <StaticSibling />
        <AnimatedLeaf />
      </AnimationTickProvider>,
      {
        stdin: Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} }),
        stdout: new Sink(),
        stderr: new PassThrough(),
        interactive: true,
        patchConsole: false,
        alternateScreen: false,
        maxFps: 1000,
      },
    );
    try {
      await vi.waitFor(() => expect(leafRenders).toBeGreaterThan(2));
      expect(staticRenders).toBe(1);

      const beforeDisable = leafRenders;
      setEnabled(false);
      await vi.waitFor(() => expect(leafRenders).toBeGreaterThan(beforeDisable));
      await app.waitUntilRenderFlush();
      const settledLeaf = leafRenders;
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(leafRenders).toBe(settledLeaf);
      expect(staticRenders).toBe(1);
    } finally {
      app.unmount();
    }
  });

  it("aggregates all wheel events in a single burst chunk without dropping rows", async () => {
    const lines: Line[] = Array.from({ length: 80 }, (_, index) => ({
      id: index + 1,
      role: index % 2 === 0 ? "you" : "codex",
      text: `Message line ${index + 1}`,
      spaceBefore: index > 0,
    }));
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
    let state: TranscriptViewportState = createTranscriptViewportState();
    const app = render(
      <TranscriptViewport
        lines={lines}
        linesRevision={1}
        width={80}
        height={16}
        outputsExpanded={false}
        focused={false}
        inputActive
        state={state}
        onStateChange={updater => { state = updater(state); }}
        onReturnToComposer={() => {}}
        showLogo={false}
      />,
      {
        stdin,
        stdout: new Sink(),
        stderr: new PassThrough(),
        patchConsole: false,
      },
    );
    try {
      await app.waitUntilRenderFlush();
      stdin.write("\u001b[<64;10;5M".repeat(5));
      await vi.waitFor(() => expect(state.autoFollow).toBe(false));
      await app.waitUntilRenderFlush();
      const burstAnchor = state.anchorBlockKey;
      const burstIdx = lines.findIndex(line => burstAnchor === `id:${line.id}`);
      expect(burstIdx).toBeGreaterThanOrEqual(0);

      let oneEventState: TranscriptViewportState = createTranscriptViewportState();
      app.rerender(
        <TranscriptViewport
          lines={lines}
          linesRevision={1}
          width={80}
          height={16}
          outputsExpanded={false}
          focused={false}
          inputActive
          state={oneEventState}
          onStateChange={updater => { oneEventState = updater(oneEventState); }}
          onReturnToComposer={() => {}}
          showLogo={false}
        />,
      );
      await app.waitUntilRenderFlush();
      stdin.write("\u001b[<64;10;5M");
      await vi.waitFor(() => expect(oneEventState.autoFollow).toBe(false));
      await app.waitUntilRenderFlush();
      const oneIdx = lines.findIndex(line => oneEventState.anchorBlockKey === `id:${line.id}`);
      expect(oneIdx).toBeGreaterThanOrEqual(0);
      expect(burstIdx).toBeLessThan(oneIdx);
    } finally {
      app.unmount();
    }
  });

  it("releases printed BatchedStatic batch item references after commit", async () => {
    const items = Array.from({ length: 150 }, (_, index) => ({ id: index, text: `Row ${index}` }));
    const refSnapshots: Array<number> = [];
    const app = render(
      <BatchedStatic items={items}>
        {(item) => {
          refSnapshots.push(item.id);
          return <Text key={item.id}>{item.text}</Text>;
        }}
      </BatchedStatic>,
      {
        stdin: Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} }),
        stdout: new Sink(),
        stderr: new PassThrough(),
        patchConsole: false,
      },
    );
    try {
      await app.waitUntilRenderFlush();
      expect(refSnapshots.length).toBe(150);
      refSnapshots.length = 0;
      app.rerender(
        <BatchedStatic items={items}>
          {(item) => {
            refSnapshots.push(item.id);
            return <Text key={item.id}>{item.text}</Text>;
          }}
        </BatchedStatic>,
      );
      await app.waitUntilRenderFlush();
      expect(refSnapshots.length).toBe(0);
    } finally {
      app.unmount();
    }
  });
});
