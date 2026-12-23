import { createContext, useContext, useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";

export type AnimationClockSnapshot = {
  tick: number;
  nowMs: number;
};

class AnimationClock {
  private snapshot: AnimationClockSnapshot = { tick: 0, nowMs: Date.now() };
  private intervalMs = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    this.syncTimer();
    return () => {
      this.listeners.delete(listener);
      this.syncTimer();
    };
  };

  readonly getSnapshot = (): AnimationClockSnapshot => this.snapshot;

  setIntervalMs(nextMs: number): void {
    const normalized = nextMs > 0 ? nextMs : 0;
    if (this.intervalMs === normalized) return;
    this.intervalMs = normalized;
    this.syncTimer(true);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.listeners.clear();
  }

  private syncTimer(restart = false): void {
    if (this.timer && (restart || this.intervalMs <= 0 || this.listeners.size === 0)) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (!this.timer && this.intervalMs > 0 && this.listeners.size > 0) {
      this.timer = setInterval(() => {
        this.snapshot = { tick: this.snapshot.tick + 1, nowMs: Date.now() };
        for (const listener of this.listeners) listener();
      }, this.intervalMs);
    }
  }
}

const FALLBACK_SNAPSHOT: AnimationClockSnapshot = { tick: 0, nowMs: 0 };
const AnimationClockContext = createContext<AnimationClock | undefined>(undefined);

export function AnimationTickProvider({ intervalMs, children }: { intervalMs: number; children: ReactNode }) {
  const clockRef = useRef<AnimationClock | undefined>(undefined);
  if (!clockRef.current) clockRef.current = new AnimationClock();
  const clock = clockRef.current;

  useEffect(() => {
    clock.setIntervalMs(intervalMs);
  }, [clock, intervalMs]);

  useEffect(() => () => {
    clock.dispose();
  }, [clock]);

  // Context value identity never changes, so non-animated subtrees never re-render on ticks.
  return <AnimationClockContext value={clock}>{children}</AnimationClockContext>;
}

const noopSubscribe = () => () => {};
const fallbackGetSnapshot = () => FALLBACK_SNAPSHOT;

export function useAnimationClock(enabled = true): AnimationClockSnapshot {
  const clock = useContext(AnimationClockContext);
  return useSyncExternalStore(
    enabled && clock ? clock.subscribe : noopSubscribe,
    enabled && clock ? clock.getSnapshot : fallbackGetSnapshot,
    fallbackGetSnapshot,
  );
}

export function useAnimationTick(enabled = true): number {
  return useAnimationClock(enabled).tick;
}
