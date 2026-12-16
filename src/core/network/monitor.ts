import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

/**
 * Host-level network availability, distinct from adapter-to-provider stream health:
 * - "online": routable interface exists and bounded connectivity probe succeeded.
 * - "inconclusive": routable interface exists, but public endpoint probe failed (could be upstream
 *   outage OR a firewall/proxy blocking public probe URLs; never confirmed offline on its own).
 * - "offline": confirmed local link loss — zero routable non-internal OS interfaces exist.
 * - "unknown": routable interface exists and no connectivity probe has completed yet.
 */
export type NetworkAvailability = "unknown" | "online" | "inconclusive" | "offline";

export type NetworkEventKind =
  | "interface_change"
  | "connectivity_degraded"
  | "connectivity_lost"
  | "connectivity_restored";

export type NetworkSnapshot = {
  availability: NetworkAvailability;
  hasActiveInterface: boolean;
  interfaceFingerprint: string;
  interfaces: string[];
  consecutiveProbeFailures: number;
  checkedAt?: number;
  lastChangeAt?: number;
};

export type NetworkEvent = {
  kind: NetworkEventKind;
  /** True only for confirmed local link loss (`connectivity_lost`); suspected changes/probes are false. */
  confirmed: boolean;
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
  /** Bounded shared connectivity check interval during active execution when interfaces are unchanged. */
  activeProbeIntervalMs?: number;
  /** Base retry cadence after a failed connectivity probe (exponentially backed off up to maxProbeBackoffMs). */
  offlineProbeIntervalMs?: number;
  /** Upper bound for exponential backoff after consecutive failed public probes. */
  maxProbeBackoffMs?: number;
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
  activeProbeIntervalMs: 15_000,
  offlineProbeIntervalMs: 5_000,
  maxProbeBackoffMs: 60_000,
} as const;

type InFlightProbe = {
  seq: number;
  promise: Promise<boolean>;
  controller: AbortController;
  explicitWaiters: number;
  background: boolean;
};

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
 * A failure is treated as inconclusive (not confirmed offline) unless corroborated by link loss
 * or an adapter transport failure.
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
  private readonly activeProbeIntervalMs: number;
  private readonly offlineProbeIntervalMs: number;
  private readonly maxProbeBackoffMs: number;
  private readonly readInterfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  private readonly probe: (signal: AbortSignal) => Promise<boolean>;
  private readonly now: () => number;

  private readonly subscribers = new Set<NetworkListener>();
  private readonly activeProbes = new Set<AbortController>();
  private snapshot: NetworkSnapshot;
  private latestSeenFingerprint: string;
  private latestSeenInterfaces: string[];
  private activeSinceAt?: number;
  private observationSeq = 0;
  private pollTimer?: NodeJS.Timeout;
  private debounceTimer?: NodeJS.Timeout;
  private inFlightProbe?: InFlightProbe;
  private disposed = false;

  constructor(options: NetworkMonitorOptions = {}) {
    this.pollIntervalMs = Math.max(20, options.pollIntervalMs ?? DEFAULT_NETWORK_MONITOR_OPTIONS.pollIntervalMs);
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_NETWORK_MONITOR_OPTIONS.debounceMs);
    this.probeTimeoutMs = Math.max(50, options.probeTimeoutMs ?? DEFAULT_NETWORK_MONITOR_OPTIONS.probeTimeoutMs);
    this.probeCooldownMs = Math.max(0, options.probeCooldownMs ?? DEFAULT_NETWORK_MONITOR_OPTIONS.probeCooldownMs);
    this.activeProbeIntervalMs = Math.max(50, options.activeProbeIntervalMs ?? DEFAULT_NETWORK_MONITOR_OPTIONS.activeProbeIntervalMs);
    this.offlineProbeIntervalMs = Math.max(50, options.offlineProbeIntervalMs ?? DEFAULT_NETWORK_MONITOR_OPTIONS.offlineProbeIntervalMs);
    this.maxProbeBackoffMs = Math.max(
      this.offlineProbeIntervalMs,
      options.maxProbeBackoffMs ?? DEFAULT_NETWORK_MONITOR_OPTIONS.maxProbeBackoffMs,
    );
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
      consecutiveProbeFailures: 0,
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

  /**
   * Inspect OS network interfaces and run bounded shared connectivity checks when due.
   * Detects both OS interface/IP changes and upstream connectivity loss with unchanged interfaces.
   */
  poll(): void {
    if (this.disposed) return;
    const current = fingerprintInterfaces(this.readInterfaces());
    if (current.interfaceFingerprint !== this.latestSeenFingerprint) {
      this.latestSeenFingerprint = current.interfaceFingerprint;
      this.latestSeenInterfaces = current.interfaces;
      this.scheduleCommit();
      return;
    }
    if (this.subscribers.size === 0 || !current.hasActiveInterface || this.inFlightProbe || this.debounceTimer) {
      return;
    }
    const now = this.now();
    const referenceAt = this.snapshot.checkedAt ?? this.activeSinceAt ?? now;
    const requiredGapMs = this.nextBackgroundProbeGapMs();
    if (now - referenceAt >= requiredGapMs) {
      void this.runProbe({ force: true, background: true });
    }
  }

  async checkAvailability(options: { force?: boolean } = {}): Promise<boolean> {
    return this.runProbe({ force: Boolean(options.force), background: false });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.observationSeq++;
    this.subscribers.clear();
    this.stopPolling();
    for (const controller of [...this.activeProbes]) controller.abort();
    this.activeProbes.clear();
    this.inFlightProbe = undefined;
  }

  private nextBackgroundProbeGapMs(): number {
    if (this.snapshot.availability === "inconclusive" || this.snapshot.availability === "offline") {
      const failures = Math.max(1, this.snapshot.consecutiveProbeFailures);
      return Math.min(this.maxProbeBackoffMs, this.offlineProbeIntervalMs * 2 ** Math.min(failures - 1, 6));
    }
    return this.activeProbeIntervalMs;
  }

  private async runProbe(opts: { force: boolean; background: boolean }): Promise<boolean> {
    if (this.disposed) return false;
    const current = fingerprintInterfaces(this.readInterfaces());
    if (!current.hasActiveInterface) {
      this.commitConfirmedOffline(current.interfaceFingerprint);
      return false;
    }

    if (
      !opts.force &&
      this.snapshot.availability !== "unknown" &&
      this.snapshot.checkedAt !== undefined &&
      this.now() - this.snapshot.checkedAt < this.probeCooldownMs
    ) {
      return this.snapshot.availability === "online";
    }

    if (this.inFlightProbe) {
      const existing = this.inFlightProbe;
      if (opts.background) {
        existing.background = true;
        return existing.promise;
      }
      existing.explicitWaiters++;
      try {
        return await existing.promise;
      } finally {
        existing.explicitWaiters = Math.max(0, existing.explicitWaiters - 1);
      }
    }

    const controller = new AbortController();
    this.activeProbes.add(controller);
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, this.probeTimeoutMs);
    timeout.unref?.();

    const probeSeq = ++this.observationSeq;
    const startFingerprint = current.interfaceFingerprint;
    const entry: InFlightProbe = {
      seq: probeSeq,
      promise: Promise.resolve(false),
      controller,
      explicitWaiters: opts.background ? 0 : 1,
      background: opts.background,
    };

    const promise = (async (): Promise<boolean> => {
      try {
        const reachable = await this.probe(controller.signal);
        if (this.disposed || (controller.signal.aborted && !timedOut)) return false;
        const post = fingerprintInterfaces(this.readInterfaces());
        // Drop stale probe results if a newer observation or interface change superseded this probe.
        if (probeSeq !== this.observationSeq || post.interfaceFingerprint !== startFingerprint) {
          return this.snapshot.availability === "online";
        }
        if (!post.hasActiveInterface) {
          this.commitConfirmedOffline(this.snapshot.interfaceFingerprint);
          return false;
        }
        const prevAvail = this.snapshot.availability;
        const prevFp = this.snapshot.interfaceFingerprint;
        if (reachable && !timedOut) {
          this.snapshot = {
            ...this.snapshot,
            availability: "online",
            hasActiveInterface: true,
            interfaceFingerprint: post.interfaceFingerprint,
            interfaces: post.interfaces,
            consecutiveProbeFailures: 0,
            checkedAt: this.now(),
          };
          if (prevAvail === "offline" || prevAvail === "inconclusive") {
            this.emit("connectivity_restored", prevFp, false);
          }
          return true;
        }
        const failures = this.snapshot.consecutiveProbeFailures + 1;
        this.snapshot = {
          ...this.snapshot,
          availability: "inconclusive",
          hasActiveInterface: true,
          interfaceFingerprint: post.interfaceFingerprint,
          interfaces: post.interfaces,
          consecutiveProbeFailures: failures,
          checkedAt: this.now(),
        };
        if (prevAvail !== "inconclusive" && prevAvail !== "offline") {
          this.emit("connectivity_degraded", prevFp, false);
        }
        return false;
      } catch {
        if (this.disposed || (controller.signal.aborted && !timedOut)) return false;
        const post = fingerprintInterfaces(this.readInterfaces());
        if (probeSeq !== this.observationSeq || post.interfaceFingerprint !== startFingerprint) {
          return this.snapshot.availability === "online";
        }
        const prevAvail = this.snapshot.availability;
        const prevFp = this.snapshot.interfaceFingerprint;
        this.snapshot = {
          ...this.snapshot,
          availability: post.hasActiveInterface ? "inconclusive" : "offline",
          hasActiveInterface: post.hasActiveInterface,
          interfaceFingerprint: post.interfaceFingerprint,
          interfaces: post.interfaces,
          consecutiveProbeFailures: this.snapshot.consecutiveProbeFailures + 1,
          checkedAt: this.now(),
        };
        if (!post.hasActiveInterface && prevAvail !== "offline") {
          this.emit("connectivity_lost", prevFp, true);
        } else if (post.hasActiveInterface && prevAvail !== "inconclusive" && prevAvail !== "offline") {
          this.emit("connectivity_degraded", prevFp, false);
        }
        return false;
      } finally {
        clearTimeout(timeout);
        this.activeProbes.delete(controller);
        if (this.inFlightProbe === entry) this.inFlightProbe = undefined;
      }
    })();

    entry.promise = promise;
    this.inFlightProbe = entry;
    try {
      return await promise;
    } finally {
      if (!opts.background) {
        entry.explicitWaiters = Math.max(0, entry.explicitWaiters - 1);
      }
    }
  }

  private commitConfirmedOffline(previousFingerprint: string): void {
    const prevAvail = this.snapshot.availability;
    const prevFp = this.snapshot.interfaceFingerprint;
    this.observationSeq++;
    this.latestSeenFingerprint = "";
    this.latestSeenInterfaces = [];
    this.cancelUnusedBackgroundProbe(true);
    const timestamp = this.now();
    this.snapshot = {
      availability: "offline",
      hasActiveInterface: false,
      interfaceFingerprint: "",
      interfaces: [],
      consecutiveProbeFailures: 0,
      checkedAt: timestamp,
      lastChangeAt: prevFp !== "" ? timestamp : this.snapshot.lastChangeAt,
    };
    if (prevAvail !== "offline" || prevFp !== "") {
      this.emit("connectivity_lost", previousFingerprint || prevFp, true);
    }
  }

  private cancelUnusedBackgroundProbe(detachForNewObservation = false): void {
    if (!this.inFlightProbe) return;
    if (this.inFlightProbe.explicitWaiters === 0) {
      const target = this.inFlightProbe;
      this.inFlightProbe = undefined;
      target.controller.abort();
      return;
    }
    this.inFlightProbe.background = false;
    if (detachForNewObservation) {
      // Let explicit waiters finish uninterrupted while newer observations start a fresh probe.
      this.inFlightProbe = undefined;
    }
  }

  private startPolling(): void {
    const baseline = fingerprintInterfaces(this.readInterfaces());
    this.activeSinceAt = this.now();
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
    this.activeSinceAt = undefined;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    // Cancel any unneeded background probe without interrupting explicit checkAvailability() callers.
    this.cancelUnusedBackgroundProbe();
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

    const nextInterfaces = [...this.latestSeenInterfaces];
    const hasActiveInterface = nextInterfaces.length > 0;
    if (!hasActiveInterface) {
      this.commitConfirmedOffline(prevFp);
      return;
    }

    // Supersede any older observation/background probe so stale results cannot overwrite this switch.
    this.observationSeq++;
    this.cancelUnusedBackgroundProbe(true);
    const timestamp = this.now();
    this.snapshot = {
      ...this.snapshot,
      hasActiveInterface: true,
      interfaceFingerprint: nextFp,
      interfaces: nextInterfaces,
      consecutiveProbeFailures: 0,
      lastChangeAt: timestamp,
    };
    this.emit("interface_change", prevFp, false);
    if (this.subscribers.size > 0) {
      void this.runProbe({ force: true, background: true });
    }
  }

  private emit(kind: NetworkEventKind, previousFingerprint: string, confirmed: boolean): void {
    const event: NetworkEvent = {
      kind,
      confirmed,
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
