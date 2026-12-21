import React from "react";
import { PassThrough, Writable } from "node:stream";
import { render, Text } from "ink";
import { expect, it, vi } from "vitest";
import { AnimationTickProvider, useAnimationTick } from "../src/components/animation-tick.js";

class Terminal extends Writable {
  isTTY = true;
  columns = 40;
  rows = 10;
  override _write(_chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) { done(); }
}

it("keeps animation ticks inside subscribed leaves", async () => {
  let staticRenders = 0;
  let animatedRenders = 0;
  function StaticSibling() { staticRenders += 1; return <Text>Static</Text>; }
  function AnimatedLeaf() { animatedRenders += 1; return <Text>{useAnimationTick()}</Text>; }
  const instance = render(
    <AnimationTickProvider intervalMs={10}><StaticSibling /><AnimatedLeaf /></AnimationTickProvider>,
    {
      stdin: Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} }),
      stdout: new Terminal(), stderr: new PassThrough(), interactive: true,
      patchConsole: false, alternateScreen: false, maxFps: 1000,
    },
  );
  try {
    await vi.waitFor(() => expect(animatedRenders).toBeGreaterThan(1));
    expect(staticRenders).toBe(1);
  } finally {
    instance.unmount();
  }
});
