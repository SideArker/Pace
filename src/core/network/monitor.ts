import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

export type NetworkAvailability = "unknown" | "online" | "offline";

export type NetworkEventKind =
  | "interface_change"
  | "connectivity_lost"
  | "connectivity_restored";

export type NetworkSnapshot = {
  /** Host-level network availability, distinct from adapter-to-provider stream health. */
  availability: NetworkAvailability;
  hasActiveInterface: boolean;
  interfaceFingerprint: string;
  interfaces: string[];
  checkedAt?: number;
  lastChangeAt?: number;
};

export type NetworkEvent = {
  kind: NetworkEventKind;
  snapshot: NetworkSnapshot;
  previousFingerprint: string;
  timestamp: number;
};

export type NetworkListener = (event: NetworkEvent) => void;

export type NetworkMonitorLike = {
  getSnapshot(): NetworkSnapshot;
  subscribe(listener: NetworkListener): () => void;
  checkAvailability(options?: { force?: boolean }): Promise<boolean>;
  dispose(): void;
};

export type NetworkMonitorOptions = {
  pollIntervalMs?: number;
  debounceMs?: number;
  probeTimeoutMs?: number;
  probeCooldownMs?: number;
  offlineProbeIntervalMs?: number;
  probeUrls?: readonly string[];
  readInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  probe?: (signal: AbortSignal) => Promise<boolean>;
  now?: () => number;
};

export const DEFAULT_NETWORK_PROBE_URLS = [
  "https://connectivitycheck.gstatic.com/generate_204",
  "https://cloudflare.com/cdn-cgi/trace",
] as const;

export const DEFAULT_NETWORK_MONITOR_OPTIONS = {
  pollIntervalMs: 2_000,
  debounceMs: 400,
  probeTimeoutMs: 3_000,
  probeCooldownMs: 3_000,
  offlineProbeIntervalMs: 5_000,
} as const;

function isRoutableAddress(info: NetworkInterfaceInfo): boolean {
  if (info.internal) return false;
  const addr = info.address.toLowerCase();
  if (info.family === "IPv4" && addr.startsWith("169.254.")) return false;
  if (info.family === "IPv6" && addr.startsWith("fe80:")) return false;
  return Boolean(addr);
}

export function fingerprintInterfaces(
  ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): { interfaces: string[]; interfaceFingerprint: string; hasActiveInterface: boolean } {
  const entries = new Set<string>();
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (!isRoutableAddress(info)) continue;
      entries.add(`${name}:${info.family}:${info.address}`);
    }
  }
  const sorted = [...entries].sort();
  return {
    interfaces: sorted,
    interfaceFingerprint: sorted.join("|"),
    hasActiveInterface: sorted.length > 0,
  };
}

/**
 * Provider-neutral bounded HTTP reachability probe.
 * Any HTTP response (including 204/301/401/403) proves DNS/TCP/TLS/HTTP path availability.
 * Distinguishes host internet availability from any specific AI provider's auth or stream health.
 */
export async function defaultConnectivityProbe(
  signal: AbortSignal,
  urls: readonly string[] = DEFAULT_NETWORK_PROBE_URLS,
): Promise<boolean> {
  for (const url of urls) {
    if (signal.aborted) return false;
    try {
      await fetch(url, { method: "HEAD", redirect: "manual", signal });
      return true;
    } catch {
      if (signal.aborted) return false;
    }
  }
  return false;
}

export class NetworkMonitor implements NetworkMonitorLike {
  private readonly pollIntervalMs: number;
  private readonly debounceMs: number;
  private readonly probeTimeoutMs: number;
  private readonly probeCooldownMs: number;
  private readonly offlineProbeIntervalMs: number;
  private readonly readInterfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  private readonly probe: (signal: AbortSignal) => Promise<boolean>;
  private readonly now: () => number;

  private readonly subscribers = new Set<NetworkListener>();
  private readonly activeProbes = new Set<AbortController>();
  private snapshot: NetworkSnapshot;
  private latestSeenFingerprint: string;
  private latestSeenInterfaces: string[];
  private pollTimer?: NodeJS.Timeout;
  private debounceTimer?: NodeJS.Timeout;
  private inFlightProbe?: Promise<boolean>;
  private disposed = false;

  constructor(options: NetworkMonitorOptions = {}) {
    this.pollIntervalMs = Math.max(20, options.pollIntervalMs ?? DEFAULT_NETWORK_MONITOR_OPTIONS.pollIntervalMs);
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_NETWORK_MONITOR_OPTIONS.debounceMs);
    this.probeTimeoutMs = Math.max(50, options.probeTimeoutMs ?? DEFAULT_NETWORK_MONITOR_OPTIONS.probeTimeoutMs);
    this.probeCooldownMs = Math.max(0, options.probeCooldownMs ?? DEFAULT_NETWORK_MONITOR_OPTIONS.probeCooldownMs);
    this.offlineProbeIntervalMs = Math.max(50, options.offlineProbeIntervalMs ?? DEFAULT_NETWORK_MONITOR_OPTIONS.offlineProbeIntervalMs);
    this.readInterfaces = options.readInterfaces ?? networkInterfaces;
    const urls = options.probeUrls ?? DEFAULT_NETWORK_PROBE_URLS;
    this.probe = options.probe ?? (signal => defaultConnectivityProbe(signal, urls));
    this.now = options.now ?? Date.now;

    const initial = fingerprintInterfaces(this.readInterfaces());
    this.latestSeenFingerprint = initial.interfaceFingerprint;
    this.latestSeenInterfaces = initial.interfaces;
    this.snapshot = {
      availability: initial.hasActiveInterface ? "unknown" : "offline",
      hasActiveInterface: initial.hasActiveInterface,
      interfaceFingerprint: initial.interfaceFingerprint,
      interfaces: initial.interfaces,
    };
  }

  getSnapshot(): NetworkSnapshot {
    return { ...this.snapshot, interfaces: [...this.snapshot.interfaces] };
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  subscribe(listener: NetworkListener): () => void {
    if (this.disposed) return () => {};
    const first = this.subscribers.size === 0;
    this.subscribers.add(listener);
    if (first) this.startPolling();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.subscribers.delete(listener);
      if (this.subscribers.size === 0) this.stopPolling();
    };
  }

  /** Inspect OS network interfaces now; debounces rapid churn into a single change/probe cycle. */
  poll(): void {
    if (this.disposed) return;
    const current = fingerprintInterfaces(this.readInterfaces());
    if (current.interfaceFingerprint !== this.latestSeenFingerprint) {
      this.latestSeenFingerprint = current.interfaceFingerprint;
      this.latestSeenInterfaces = current.interfaces;
      this.scheduleCommit();
      return;
    }
    if (
      this.subscribers.size > 0 &&
      this.snapshot.availability === "offline" &&
      current.hasActiveInterface &&
      !this.inFlightProbe &&
      (this.snapshot.checkedAt === undefined || this.now() - this.snapshot.checkedAt >= this.offlineProbeIntervalMs)
    ) {
      void this.checkAvailability({ force: true });
    }
  }

  async checkAvailability(options: { force?: boolean } = {}): Promise<boolean> {
    if (this.disposed) return false;
    const current = fingerprintInterfaces(this.readInterfaces());
    if (!current.hasActiveInterface) {
      const prevAvail = this.snapshot.availability;
      const prevFp = this.snapshot.interfaceFingerprint;
      this.latestSeenFingerprint = "";
      this.latestSeenInterfaces = [];
      this.snapshot = {
        availability: "offline",
        hasActiveInterface: false,
        interfaceFingerprint: "",
        interfaces: [],
        checkedAt: this.now(),
        lastChangeAt: prevFp !== "" ? this.now() : this.snapshot.lastChangeAt,
      };
      if (prevAvail !== "offline") {
        this.emit("connectivity_lost", prevFp);
      }
      return false;
    }

    if (
      !options.force &&
      this.snapshot.availability !== "unknown" &&
      this.snapshot.checkedAt !== undefined &&
      this.now() - this.snapshot.checkedAt < this.probeCooldownMs
    ) {
      return this.snapshot.availability === "online";
    }

    if (this.inFlightProbe) return this.inFlightProbe;

    const controller = new AbortController();
    this.activeProbes.add(controller);
    const timeout = setTimeout(() => controller.abort(), this.probeTimeoutMs);
    timeout.unref?.();

    let run: Promise<boolean> | undefined;
    run = (async (): Promise<boolean> => {
      try {
        const reachable = await this.probe(controller.signal);
        if (this.disposed) return false;
        // Re-check local interface state in case interfaces disappeared mid-probe.
        const post = fingerprintInterfaces(this.readInterfaces());
        const ok = post.hasActiveInterface && reachable;
        const prevAvail = this.snapshot.availability;
        const prevFp = this.snapshot.interfaceFingerprint;
        this.snapshot = {
          ...this.snapshot,
          availability: ok ? "online" : "offline",
          hasActiveInterface: post.hasActiveInterface,
          interfaceFingerprint: post.interfaceFingerprint,
          interfaces: post.interfaces,
          checkedAt: this.now(),
        };
        if (!ok && prevAvail !== "offline") {
          this.emit("connectivity_lost", prevFp);
        } else if (ok && prevAvail === "offline") {
          this.emit("connectivity_restored", prevFp);
        }
        return ok;
      } catch {
        if (this.disposed) return false;
        const prevAvail = this.snapshot.availability;
        const prevFp = this.snapshot.interfaceFingerprint;
        this.snapshot = {
          ...this.snapshot,
          availability: "offline",
          checkedAt: this.now(),
        };
        if (prevAvail !== "offline") {
          this.emit("connectivity_lost", prevFp);
        }
        return false;
      } finally {
        clearTimeout(timeout);
        this.activeProbes.delete(controller);
        if (this.inFlightProbe === run) this.inFlightProbe = undefined;
      }
    })();

    this.inFlightProbe = run;
    return run;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.subscribers.clear();
    this.stopPolling();
    for (const controller of [...this.activeProbes]) controller.abort();
    this.activeProbes.clear();
    this.inFlightProbe = undefined;
  }

  private startPolling(): void {
    const baseline = fingerprintInterfaces(this.readInterfaces());
    this.latestSeenFingerprint = baseline.interfaceFingerprint;
    this.latestSeenInterfaces = baseline.interfaces;
    this.snapshot = {
      ...this.snapshot,
      hasActiveInterface: baseline.hasActiveInterface,
      interfaceFingerprint: baseline.interfaceFingerprint,
      interfaces: baseline.interfaces,
      availability: baseline.hasActiveInterface ? this.snapshot.availability : "offline",
    };
    this.pollTimer = setInterval(() => this.poll(), this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
  }

  private scheduleCommit(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.debounceMs === 0) {
      this.commitInterfaceChange();
      return;
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.commitInterfaceChange();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  private commitInterfaceChange(): void {
    if (this.disposed) return;
    const prevFp = this.snapshot.interfaceFingerprint;
    const nextFp = this.latestSeenFingerprint;
    if (nextFp === prevFp) return;

    const prevAvail = this.snapshot.availability;
    const nextInterfaces = [...this.latestSeenInterfaces];
    const hasActiveInterface = nextInterfaces.length > 0;
    const timestamp = this.now();

    if (!hasActiveInterface) {
      this.snapshot = {
        availability: "offline",
        hasActiveInterface: false,
        interfaceFingerprint: "",
        interfaces: [],
        checkedAt: timestamp,
        lastChangeAt: timestamp,
      };
      if (prevAvail !== "offline" || prevFp !== "") {
        this.emit("connectivity_lost", prevFp);
      }
      return;
    }

    this.snapshot = {
      ...this.snapshot,
      hasActiveInterface: true,
      interfaceFingerprint: nextFp,
      interfaces: nextInterfaces,
      lastChangeAt: timestamp,
    };
    this.emit("interface_change", prevFp);
    void this.checkAvailability({ force: true });
  }

  private emit(kind: NetworkEventKind, previousFingerprint: string): void {
    const event: NetworkEvent = {
      kind,
      snapshot: this.getSnapshot(),
      previousFingerprint,
      timestamp: this.now(),
    };
    for (const listener of [...this.subscribers]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so one session cannot break network monitoring for others.
      }
    }
  }
}

let sharedMonitor: NetworkMonitor | undefined;

export function getSharedNetworkMonitor(): NetworkMonitor {
  sharedMonitor ??= new NetworkMonitor();
  return sharedMonitor;
}

export function resetSharedNetworkMonitor(): void {
  sharedMonitor?.dispose();
  sharedMonitor = undefined;
}
