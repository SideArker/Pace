import { expect, it, vi } from 'vitest';
import { React, render, PassThrough, qrcode, pairingLink, security, RemoteManager, wrapRemoteLogs, Terminal, instances, mount, remoteHost } from './fixtures/remote-screen.js';

// Keep Ink App lifecycles in isolated workers: reusing Yoga across three roots
// can report an invalid root height and exhaust memory in the renderer.
it('keeps the screen usable after a stop failure and lets the user retry', async () => {
  const remote = remoteHost();
  const ui = await mount(); await ui.submit('/remote');
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Scan with your phone camera'));
  remote.host.close.mockRejectedValueOnce(new Error('Close failed'));
  ui.stdin.write('s'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.stdout.writes.join('')).toContain('Stop failed'));
  ui.stdin.write('s'); await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(remote.host.close).toHaveBeenCalledTimes(2));
  await remote.host.close.mock.results[1]!.value;
  await ui.instance.waitUntilRenderFlush();
  await vi.waitFor(() => expect(ui.stdout.writes.some(frame => frame.includes('Remote host stopped.'))).toBe(true));
});
