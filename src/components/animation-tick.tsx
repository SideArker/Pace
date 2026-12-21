import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

const AnimationTickContext = createContext(0);

export function AnimationTickProvider({ intervalMs, children }: { intervalMs: number; children: ReactNode }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (intervalMs <= 0) return;
    const timer = setInterval(() => setTick(value => value + 1), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return <AnimationTickContext value={tick}>{children}</AnimationTickContext>;
}

export function useAnimationTick(): number {
  return useContext(AnimationTickContext);
}
