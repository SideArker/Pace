import { expect, it, vi } from 'vitest';
import { React, render, PassThrough, qrcode, pairingLink, security, RemoteManager, wrapRemoteLogs, Terminal, instances, mount, remoteHost } from './fixtures/remote-screen.js';

// Keep Ink App lifecycles in isolated workers: reusing Yoga across three roots
// can report an invalid root height and exhaust memory in the renderer.
it('defaults to keeping an existing session and requires explicit selection before overriding', async () => {
  const remote = remoteHost(); const locked = new security.RemoteLockError(JSON.stringify({ pid: 4242 }));
  remote.start.mockRejectedValueOnce(locked);
  const takeover = vi.spyOn(security, 'overrideRemoteLock').mockResolvedValue();
  const ui = await mount(); await ui.submit('/remote');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Override this remote session?'));
  expect(ui.stdout.writes.join('')).toContain('recorded PID 4242');
  expect(takeover).not.toHaveBeenCalled();
  ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  expect(takeover).not.toHaveBeenCalled();
  remote.start.mockRejectedValueOnce(locked);
  await ui.submit('/remote');
  await vi.waitFor(() => expect(remote.start).toHaveBeenCalledTimes(2));
  await ui.instance.waitUntilRenderFlush();
  ui.stdin.write('\x1b[B'); await ui.instance.waitUntilRenderFlush();
  ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(takeover).toHaveBeenCalledWith(expect.any(String), locked));
  await vi.waitFor(() => expect(remote.start).toHaveBeenCalledTimes(3));
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Scan with your phone camera'));
});

it('shows takeover and startup failures in the screen and allows retry', async () => {
  const remote = remoteHost();
  remote.start.mockRejectedValueOnce(new security.RemoteLockError('4242'));
  vi.spyOn(security, 'overrideRemoteLock').mockRejectedValue(new Error('Previous host is still stopping'));
  const ui = await mount(); await ui.submit('/remote');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Override this remote session?'));
  await ui.instance.waitUntilRenderFlush();
  ui.stdin.write('\x1b[B'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('❯ Override session'));
  ui.stdin.write('\r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Previous host is still stopping'));
  expect(remote.start).toHaveBeenCalledOnce();
  ui.stdin.write('r'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(remote.start).toHaveBeenCalledTimes(2));
});
