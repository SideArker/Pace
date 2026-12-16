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
  expect(events.map(e => e.kind)).toEqual(["interface_change"]);
  expect(events[0]?.previousFingerprint).toBe("wlan0:IPv4:192.168.1.10");
  expect(events[0]?.snapshot.interfaceFingerprint).toBe("eth0:IPv4:10.0.0.3");
  expect(probeCalls).toBe(1);
  expect(monitor.getSnapshot().availability).toBe("online");

  unsub();
  expect(monitor.subscriberCount).toBe(0);
});

it("detects connectivity loss on interface drop and restoration when interface and probe recover", async () => {
  let current: NodeJS.Dict<NetworkInterfaceInfo[]> = { wlan0: [iface("192.168.1.10")] };
  let probeOk = true;
  let probeCalls = 0;
  const events: NetworkEvent[] = [];
  const monitor = track(new NetworkMonitor({
    pollIntervalMs: 5_000,
    debounceMs: 10,
    offlineProbeIntervalMs: 50,
    readInterfaces: () => current,
    probe: async () => { probeCalls++; return probeOk; },
  }));

  const unsub = monitor.subscribe(e => events.push(e));
  expect(await monitor.checkAvailability({ force: true })).toBe(true);
  expect(monitor.getSnapshot().availability).toBe("online");

  // 1. All routable interfaces disappear -> immediate offline without wasting a network probe.
  const callsBeforeDrop = probeCalls;
  current = { lo: [iface("127.0.0.1", "IPv4", true)] };
  monitor.poll();
  await new Promise(r => setTimeout(r, 40));
  expect(monitor.getSnapshot().availability).toBe("offline");
  expect(events.map(e => e.kind)).toEqual(["connectivity_lost"]);
  expect(probeCalls).toBe(callsBeforeDrop);

  // 2. Interface comes back while upstream WAN is still down -> stays offline until probe succeeds.
  probeOk = false;
  current = { wlan0: [iface("192.168.1.11")] };
  monitor.poll();
  await new Promise(r => setTimeout(r, 40));
  expect(events.map(e => e.kind)).toEqual(["connectivity_lost", "interface_change"]);
  expect(monitor.getSnapshot().availability).toBe("offline");

  // 3. Upstream WAN recovers -> offline periodic poll detects connectivity_restored.
  probeOk = true;
  await new Promise(r => setTimeout(r, 60));
  monitor.poll();
  await new Promise(r => setTimeout(r, 40));
  expect(monitor.getSnapshot().availability).toBe("online");
  expect(events.map(e => e.kind)).toEqual(["connectivity_lost", "interface_change", "connectivity_restored"]);

  unsub();
});

it("coalesces concurrent probes into single-flight, honors cooldown, and aborts hanging probes on timeout/dispose", async () => {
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

  // 5 concurrent checks share 1 single probe.
  const results = await Promise.all(Array.from({ length: 5 }, () => monitor.checkAvailability({ force: true })));
  expect(results).toEqual([true, true, true, true, true]);
  expect(probeCalls).toBe(1);

  // Within cooldown, non-forced check returns cached availability without re-probing.
  now += 500;
  expect(await monitor.checkAvailability()).toBe(true);
  expect(probeCalls).toBe(1);

  // Past cooldown, probes again.
  now += 3_000;
  expect(await monitor.checkAvailability()).toBe(true);
  expect(probeCalls).toBe(2);

  // Hanging probe aborts via probeTimeoutMs and marks availability offline.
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
  expect(timeoutMonitor.getSnapshot().availability).toBe("offline");

  // Dispose aborts in-flight probes and clears subscribers.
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
    // Previously networkReachable("agy") blindly returned true; now it uses the provider-neutral monitor.
    expect(await networkReachable("agy")).toBe(false);
    expect(await networkReachable("codex")).toBe(false);
    // Probe URL must NOT be hardcoded to OpenAI.
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes("api.openai.com"))).toBe(true);

    globalThis.fetch = vi.fn(async () => new Response(null, { status: 204 })) as typeof fetch;
    expect(await networkReachable("agy")).toBe(true);
    expect(await networkReachable("codex")).toBe(true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
