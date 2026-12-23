import React from 'react';
import { PassThrough, Writable } from 'node:stream';
import { render, Text } from 'ink';
import { expect, it, vi } from 'vitest';
import { BatchedStatic } from '../src/components/BatchedStatic.js';

class Terminal extends Writable {
  isTTY = true;
  columns = 80;
  rows = 24;
  override _write(_chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) { done(); }
}

it('prints initial history and successive partial batches once, preserving order across overlays', async () => {
  const printed: number[] = [];
  const view = (items: number[]) => <BatchedStatic items={items}>{item => {
    printed.push(item);
    return <Text key={item}>row-{item}</Text>;
  }}</BatchedStatic>;
  const initial = Array.from({ length: 260 }, (_, index) => index);
  const instance = render(view(initial), {
    stdin: Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} }),
    stdout: new Terminal(), stderr: new PassThrough(), interactive: true,
    patchConsole: false, alternateScreen: false, maxFps: 1000,
  });
  try {
    await vi.waitFor(() => expect(printed).toEqual(initial));
    await instance.waitUntilRenderFlush();
    instance.rerender(view([...initial, 260]));
    await vi.waitFor(() => expect(printed).toEqual([...initial, 260]));
    await instance.waitUntilRenderFlush();
    instance.rerender(view([]));
    await instance.waitUntilRenderFlush();
    instance.rerender(view([...initial, 260, 261]));
    await vi.waitFor(() => expect(printed).toEqual([...initial, 260, 261]));
  } finally { instance.unmount(); }
});
