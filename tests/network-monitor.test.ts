import { afterEach, expect, it, vi } from "vitest";
import type { NetworkInterfaceInfo } from "node:os";
import {
  NetworkMonitor,
  fingerprintInterfaces,
  getSharedNetworkMonitor,
  resetSharedNetworkMonitor,
  type NetworkEvent,
} from "../src/core/network/index.js";
import { networkReachable } from "../src/core/usage-retry.js";

function iface(address: string, family: "IPv4" | "IPv6" = "IPv4", internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: family === "IPv4" ? "255.255.255.0" : "ffff:ffff:ffff:ffff::",
    family,
    mac: "00:11:22:33:44:55",
    internal,
    cidr: `${address}/${family === "IPv4" ? 24 : 64}`,
    ...(family === "IPv6" ? { scopeid: 0 } : {}),
  } as NetworkInterfaceInfo;
}

const monitors: NetworkMonitor[] = [];
function track(monitor: NetworkMonitor): NetworkMonitor {
  monitors.push(monitor);
  return monitor;
}

afterEach(() => {
  for (const m of monitors.splice(0)) m.dispose();
  resetSharedNetworkMonitor();
});

it("fingerprints routable non-internal interfaces while ignoring loopback and link-local churn", () => {
  const fp = fingerprintInterfaces({
    lo: [iface("127.0.0.1", "IPv4", true), iface("::1", "IPv6", true)],
    wlan0: [iface("169.254.10.2", "IPv4"), iface("fe80::1", "IPv6"), iface("192.168.1.42", "IPv4")],
    eth0: [iface("10.0.0.8", "IPv4")],
  });
  expect(fp.hasActiveInterface).toBe(true);
  expect(fp.interfaces).toEqual(["eth0:IPv4:10.0.0.8", "wlan0:IPv4:192.168.1.42"]);
  expect(fp.interfaceFingerprint).toBe("eth0:IPv4:10.0.0.8|wlan0:IPv4:192.168.1.42");

  const none = fingerprintInterfaces({
    lo: [iface("127.0.0.1", "IPv4", true)],
    wlan0: [iface("fe80::abcd", "IPv6")],
  });
  expect(none.hasActiveInterface).toBe(false);
  expect(none.interfaceFingerprint).toBe("");
});

it("debounces rapid interface churn and ignores transient flaps back to the original interface", async () => {
  let current: NodeJS.Dict<NetworkInterfaceInfo[]> = { wlan0: [iface("192.168.1.10")] };
  let probeCalls = 0;
  const events: NetworkEvent[] = [];
  const monitor = track(new NetworkMonitor({
    pollIntervalMs: 5_000,
    debounceMs: 40,
    readInterfaces: () => current,
    probe: async () => { probeCalls++; return true; },
  }));

  const unsub = monitor.subscribe(e => events.push(e));
  // Flap away and right back within debounceMs -> zero events, zero probes.
  current = { eth0: [iface("10.0.0.2")] };
  monitor.poll();
  current = { wlan0: [iface("192.168.1.10")] };
  monitor.poll();
  await new Promise(r => setTimeout(r, 80));
  expect(events).toEqual([]);
  expect(probeCalls).toBe(0);

  // Rapid multi-step switch -> coalesces into one interface_change and one bounded probe.
  current = { eth0: [iface("10.0.0.2")] };
  monitor.poll();
  current = { eth0: [iface("10.0.0.3")] };
  monitor.poll();
  await new Promise(r => setTimeout(r, 90));
  expect(events.map(e => ({ kind: e.kind, confirmed: e.confirmed }))).toEqual([
    { kind: "interface_change", confirmed: false },
  ]);
  expect(events[0]?.previousFingerprint).toBe("wlan0:IPv4:192.168.1.10");
  expect(events[0]?.snapshot.interfaceFingerprint).toBe("eth0:IPv4:10.0.0.3");
  expect(probeCalls).toBe(1);
  expect(monitor.getSnapshot().availability).toBe("online");

  unsub();
  expect(monitor.subscriberCount).toBe(0);
});

it("distinguishes confirmed local link loss from inconclusive public probe failures and detects restoration", async () => {
  let current: NodeJS.Dict<NetworkInterfaceInfo[]> = { wlan0: [iface("192.168.1.10")] };
  let probeOk = true;
  let probeCalls = 0;
  let now = 1_000;
  const events: NetworkEvent[] = [];
  const monitor = track(new NetworkMonitor({
    pollIntervalMs: 5_000,
    debounceMs: 10,
    offlineProbeIntervalMs: 100,
    maxProbeBackoffMs: 400,
    readInterfaces: () => current,
    now: () => now,
    probe: async () => { probeCalls++; return probeOk; },
  }));

  const unsub = monitor.subscribe(e => events.push(e));
  expect(await monitor.checkAvailability({ force: true })).toBe(true);
  expect(monitor.getSnapshot().availability).toBe("online");

  // 1. All routable interfaces disappear -> confirmed offline without running an HTTP probe.
  const callsBeforeDrop = probeCalls;
  current = { lo: [iface("127.0.0.1", "IPv4", true)] };
  monitor.poll();
  await new Promise(r => setTimeout(r, 35));
  expect(monitor.getSnapshot().availability).toBe("offline");
  expect(events.map(e => ({ kind: e.kind, confirmed: e.confirmed }))).toEqual([
    { kind: "connectivity_lost", confirmed: true },
  ]);
  expect(probeCalls).toBe(callsBeforeDrop);

  // 2. Interface returns while public probe fails -> inconclusive (not confirmed offline).
  probeOk = false;
  current = { wlan0: [iface("192.168.1.11")] };
  monitor.poll();
  await new Promise(r => setTimeout(r, 35));
  expect(monitor.getSnapshot().availability).toBe("inconclusive");
  expect(events.map(e => e.kind)).toEqual(["connectivity_lost", "interface_change"]);

  // 3. Upstream connectivity returns -> backed-off re-probe emits connectivity_restored.
  probeOk = true;
  now += 150;
  monitor.poll();
  await new Promise(r => setTimeout(r, 35));
  expect(monitor.getSnapshot().availability).toBe("online");
  expect(monitor.getSnapshot().consecutiveProbeFailures).toBe(0);
  expect(events.map(e => e.kind)).toEqual(["connectivity_lost", "interface_change", "connectivity_restored"]);

  unsub();
});

it("detects upstream connectivity loss with unchanged interfaces via bounded periodic checks and exponential backoff", async () => {
  const current: NodeJS.Dict<NetworkInterfaceInfo[]> = { wlan0: [iface("192.168.1.10")] };
  let probeOk = true;
  let probeCalls = 0;
  let now = 10_000;
  const events: NetworkEvent[] = [];
  const monitor = track(new NetworkMonitor({
    pollIntervalMs: 5_000,
    activeProbeIntervalMs: 1_000,
    offlineProbeIntervalMs: 500,
    maxProbeBackoffMs: 2_000,
    readInterfaces: () => current,
    now: () => now,
    probe: async () => { probeCalls++; return probeOk; },
  }));

  const unsub = monitor.subscribe(e => events.push(e));
  // Before activeProbeIntervalMs elapses, polling makes zero network traffic.
  now += 800;
  monitor.poll();
  await new Promise(r => setTimeout(r, 20));
  expect(probeCalls).toBe(0);

  // At activeProbeIntervalMs, upstream has failed while IP/interface stayed identical.
  probeOk = false;
  now += 300; // 1100ms elapsed
  monitor.poll();
  await new Promise(r => setTimeout(r, 25));
  expect(probeCalls).toBe(1);
  expect(monitor.getSnapshot()).toMatchObject({ availability: "inconclusive", consecutiveProbeFailures: 1 });
  expect(events.map(e => ({ kind: e.kind, confirmed: e.confirmed }))).toEqual([
    { kind: "connectivity_degraded", confirmed: false },
  ]);

  // Exponential backoff: 1st retry after 500ms, 2nd retry requires 1000ms (no probe storm at +600ms!).
  now += 500;
  monitor.poll();
  await new Promise(r => setTimeout(r, 25));
  expect(probeCalls).toBe(2);
  expect(monitor.getSnapshot().consecutiveProbeFailures).toBe(2);

  now += 600; // < 1000ms backoff window -> must NOT probe yet.
  monitor.poll();
  await new Promise(r => setTimeout(r, 20));
  expect(probeCalls).toBe(2);

  // Upstream recovers on next backoff window.
  probeOk = true;
  now += 500; // 1100ms >= 1000ms
  monitor.poll();
  await new Promise(r => setTimeout(r, 25));
  expect(probeCalls).toBe(3);
  expect(monitor.getSnapshot()).toMatchObject({ availability: "online", consecutiveProbeFailures: 0 });
  expect(events.map(e => e.kind)).toEqual(["connectivity_degraded", "connectivity_restored"]);

  unsub();
});

it("cancels unneeded background probes when the last subscriber leaves without interrupting explicit callers", async () => {
  const current: NodeJS.Dict<NetworkInterfaceInfo[]> = { wlan0: [iface("192.168.1.10")] };
  let now = 1_000;

  // 1. Background-only probe is aborted immediately when the last subscriber leaves.
  let bgAborted = false;
  const bgMonitor = track(new NetworkMonitor({
    pollIntervalMs: 5_000,
    activeProbeIntervalMs: 100,
    probeTimeoutMs: 5_000,
    readInterfaces: () => current,
    now: () => now,
    probe: signal => new Promise<boolean>(resolve => {
      signal.addEventListener("abort", () => { bgAborted = true; resolve(false); }, { once: true });
    }),
  }));
  const unsub1 = bgMonitor.subscribe(() => {});
  now += 150;
  bgMonitor.poll();
  await new Promise(r => setTimeout(r, 15));
  expect(bgAborted).toBe(false);
  unsub1();
  expect(bgAborted).toBe(true);
  expect(bgMonitor.subscriberCount).toBe(0);

  // 2. When an explicit checkAvailability() waiter shares the probe, last subscriber leaving does NOT abort it.
  let sharedAborted = false;
  let releaseShared!: (ok: boolean) => void;
  const sharedMonitor = track(new NetworkMonitor({
    pollIntervalMs: 5_000,
    activeProbeIntervalMs: 100,
    probeTimeoutMs: 5_000,
    readInterfaces: () => current,
    now: () => now,
    probe: signal => new Promise<boolean>(resolve => {
      releaseShared = resolve;
      signal.addEventListener("abort", () => { sharedAborted = true; resolve(false); }, { once: true });
    }),
  }));
  const unsub2 = sharedMonitor.subscribe(() => {});
  const explicitWaiter = sharedMonitor.checkAvailability({ force: true });
  await new Promise(r => setTimeout(r, 15));
  unsub2(); // Last subscriber leaves while explicit consumer still awaits the probe!
  expect(sharedAborted).toBe(false);
  releaseShared(true);
  expect(await explicitWaiter).toBe(true);
  expect(sharedMonitor.getSnapshot().availability).toBe("online");
});

it("prevents stale probe results from overwriting newer network observations", async () => {
  let current: NodeJS.Dict<NetworkInterfaceInfo[]> = { wlan0: [iface("192.168.1.10")] };
  let releaseProbe1!: (ok: boolean) => void;
  let call = 0;
  const events: NetworkEvent[] = [];
  const monitor = track(new NetworkMonitor({
    pollIntervalMs: 5_000,
    debounceMs: 0,
    probeTimeoutMs: 5_000,
    readInterfaces: () => current,
    probe: () => {
      call++;
      if (call === 1) return new Promise<boolean>(resolve => { releaseProbe1 = resolve; });
      return Promise.resolve(true); // Probe #2 on eth0 succeeds fast!
    },
  }));

  const unsub = monitor.subscribe(e => events.push(e));
  // Start slow Probe #1 on wlan0 via explicit waiter.
  const slowProbe = monitor.checkAvailability({ force: true });
  await new Promise(r => setTimeout(r, 10));

  // Interface switches to eth0 and fast Probe #2 establishes online on eth0.
  current = { eth0: [iface("10.0.0.50")] };
  monitor.poll();
  await new Promise(r => setTimeout(r, 30));
  expect(monitor.getSnapshot()).toMatchObject({
    availability: "online",
    interfaceFingerprint: "eth0:IPv4:10.0.0.50",
    consecutiveProbeFailures: 0,
  });

  // Now slow Probe #1 finishes late with false -> MUST NOT overwrite newer online observation!
  releaseProbe1(false);
  await slowProbe;
  expect(monitor.getSnapshot()).toMatchObject({
    availability: "online",
    interfaceFingerprint: "eth0:IPv4:10.0.0.50",
    consecutiveProbeFailures: 0,
  });
  expect(events.map(e => e.kind)).toEqual(["interface_change"]);
  unsub();
});

it("coalesces concurrent probes into single-flight, honors cooldown, and marks probe timeout inconclusive", async () => {
  const current: NodeJS.Dict<NetworkInterfaceInfo[]> = { wlan0: [iface("192.168.1.10")] };
  let probeCalls = 0;
  let now = 1_000;
  const monitor = track(new NetworkMonitor({
    pollIntervalMs: 5_000,
    probeCooldownMs: 3_000,
    probeTimeoutMs: 80,
    readInterfaces: () => current,
    now: () => now,
    probe: async () => {
      probeCalls++;
      await new Promise(r => setTimeout(r, 25));
      return true;
    },
  }));

  const results = await Promise.all(Array.from({ length: 5 }, () => monitor.checkAvailability({ force: true })));
  expect(results).toEqual([true, true, true, true, true]);
  expect(probeCalls).toBe(1);

  now += 500;
  expect(await monitor.checkAvailability()).toBe(true);
  expect(probeCalls).toBe(1);

  now += 3_000;
  expect(await monitor.checkAvailability()).toBe(true);
  expect(probeCalls).toBe(2);

  let aborted = false;
  const timeoutMonitor = track(new NetworkMonitor({
    probeTimeoutMs: 60,
    readInterfaces: () => current,
    probe: signal => new Promise<boolean>(resolve => {
      signal.addEventListener("abort", () => { aborted = true; resolve(false); }, { once: true });
    }),
  }));
  expect(await timeoutMonitor.checkAvailability({ force: true })).toBe(false);
  expect(aborted).toBe(true);
  // Interfaces are still up -> timed-out public probe is inconclusive, NOT confirmed offline.
  expect(timeoutMonitor.getSnapshot().availability).toBe("inconclusive");

  let disposedAbort = false;
  const disposeMonitor = new NetworkMonitor({
    probeTimeoutMs: 5_000,
    readInterfaces: () => current,
    probe: signal => new Promise<boolean>(resolve => {
      signal.addEventListener("abort", () => { disposedAbort = true; resolve(false); }, { once: true });
    }),
  });
  const unsub = disposeMonitor.subscribe(() => {});
  const pending = disposeMonitor.checkAvailability({ force: true });
  disposeMonitor.dispose();
  expect(await pending).toBe(false);
  expect(disposedAbort).toBe(true);
  expect(disposeMonitor.subscriberCount).toBe(0);
  unsub();
});

it("shares one singleton monitor and routes provider-neutral networkReachable() through it for all agents", async () => {
  const a = getSharedNetworkMonitor();
  const b = getSharedNetworkMonitor();
  expect(a).toBe(b);

  const originalFetch = globalThis.fetch;
  try {
    const fetchMock = vi.fn(async () => { throw new Error("offline"); });
    globalThis.fetch = fetchMock as typeof fetch;
    expect(await networkReachable("agy")).toBe(false);
    expect(await networkReachable("codex")).toBe(false);
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes("api.openai.com"))).toBe(true);

    globalThis.fetch = vi.fn(async () => new Response(null, { status: 204 })) as typeof fetch;
    expect(await networkReachable("agy")).toBe(true);
    expect(await networkReachable("codex")).toBe(true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
