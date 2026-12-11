import { expect, it, vi } from 'vitest';
import { React, render, PassThrough, qrcode, pairingLink, security, RemoteManager, wrapRemoteLogs, Terminal, instances, mount, remoteHost } from './fixtures/remote-screen.js';

// Keep Ink App lifecycles in isolated workers: reusing Yoga across three roots
// can report an invalid root height and exhaust memory in the renderer.
it('preserves every wrapped log row and scrolls between earliest activity and the live tail', async () => {
  const logs = Array.from({ length: 100 }, (_, index) => `Activity ${index}`);
  expect(wrapRemoteLogs(['A'.repeat(1000)], 20).join('')).toHaveLength(1000);
  expect(wrapRemoteLogs(['\x1b[31mSafe\x1b[0m\nSecond line'], 20)).toEqual(['Safe', 'Second line']);
  const stdout = new Terminal(); stdout.rows = 15;
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const instance = render(<RemoteManager width={120} height={14} status="Listening" logs={logs} error="" onStart={async () => {}} onStop={async () => {}} onPair={() => {}} onClose={() => {}} />,
    { stdout, stdin, stderr: new PassThrough(), interactive: true, patchConsole: false, maxFps: 1000 });
  instances.push(instance); await instance.waitUntilRenderFlush();
  expect(stdout.writes.join('')).toContain('Activity 99');
  stdout.writes.length = 0; stdin.write('\x1b[H'); await instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(stdout.writes.join('')).toContain('Activity 0'));
  stdout.writes.length = 0; stdin.write('\x1b[F'); await instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(stdout.writes.join('')).toContain('Activity 99'));
});

it('hides expired or clipped QR codes and offers renewal or terminal sizing guidance', async () => {
  const stdout = new Terminal(); stdout.rows = 24; stdout.columns = 80;
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {}, ref: () => {}, unref: () => {} });
  const pairing = { v: 2 as const, address: 'https://192.168.1.2:8443', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64), expiresAt: Date.now() + 120000 };
  const props = { width: 80, height: 23, status: 'Listening', logs: [], pairing, error: '', onStart: async () => {}, onStop: async () => {}, onPair: vi.fn(), onClose: vi.fn() };
  const instance = render(<RemoteManager {...props} />, { stdout, stdin, stderr: new PassThrough(), interactive: true, patchConsole: false, maxFps: 1000 });
  instances.push(instance); await instance.waitUntilRenderFlush();
  expect(stdout.writes.join('')).toContain('Resize terminal');
  stdout.writes.length = 0;
  instance.rerender(<RemoteManager {...props} pairing={{ ...pairing, token: 'c'.repeat(64), expiresAt: Date.now() - 1000 }} />);
  await instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(stdout.writes.join('')).toContain('Pairing code expired'));
  stdin.write('p'); await instance.waitUntilRenderFlush(); expect(props.onPair).toHaveBeenCalledOnce();
});
