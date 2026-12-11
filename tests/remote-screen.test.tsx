import { expect, it, vi } from 'vitest';
import { React, render, PassThrough, qrcode, pairingLink, security, RemoteManager, wrapRemoteLogs, Terminal, instances, mount, remoteHost } from './fixtures/remote-screen.js';

// Keep Ink App lifecycles in isolated workers: reusing Yoga across three roots
// can report an invalid root height and exhaust memory in the renderer.
it('opens /remote as a dedicated QR screen and retains background logs across close/reopen until explicit stop', async () => {
  const generate = vi.spyOn(qrcode, 'generate');
  const remote = remoteHost(); const ui = await mount();
  await ui.submit('/remote');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Scan with your phone camera'));
  expect(ui.stdout.writes.join('')).toMatch(/[▀▄█]/);
  expect(generate).toHaveBeenCalledWith(pairingLink(remote.host.pairing), { small: true }, expect.any(Function));
  expect(remote.start).toHaveBeenCalledOnce();
  remote.log({ kind: 'paired', message: 'Device paired: Phone' });
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Device paired: Phone'));
  ui.stdout.writes.length = 0;
  ui.stdin.write('\x1b'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Ask Pace or type /'));
  expect(remote.host.close).not.toHaveBeenCalled();
  remote.log({ kind: 'request', message: 'Background request: prompts.send' });
  ui.stdout.writes.length = 0;
  await ui.submit('/remote');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Background request: prompts.send'));
  expect(ui.stdout.writes.join('')).toContain('Device paired: Phone');
  expect(remote.start).toHaveBeenCalledOnce(); expect(remote.host.close).not.toHaveBeenCalled();
  ui.stdin.write('p'); await ui.instance.waitUntilRenderFlush();
  expect(remote.host.newPairing).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Scan with your phone camera'));
  ui.stdout.writes.length = 0;
  ui.stdin.write('\x1b'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Ask Pace or type /'));
  await ui.submit('/remote stop');
  await vi.waitFor(() => expect(remote.host.close).toHaveBeenCalledOnce());
});

it('allows closing during startup and honors /remote stop after startup completes', async () => {
  const remote = remoteHost();
  const start = remote.start.getMockImplementation()!;
  let ready!: () => void;
  remote.start.mockImplementationOnce(async options => {
    await new Promise<void>(resolve => { ready = resolve; });
    return start(options);
  });
  const ui = await mount(); await ui.submit('/remote');
  await vi.waitFor(() => expect(remote.start).toHaveBeenCalledOnce());
  ui.stdout.writes.length = 0;
  ui.stdin.write('\x1b'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Ask Pace or type /'));
  await ui.submit('/remote stop');
  expect(remote.host.close).not.toHaveBeenCalled();
  ready();
  await vi.waitFor(() => expect(remote.host.close).toHaveBeenCalledOnce());
});
