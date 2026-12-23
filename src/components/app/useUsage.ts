import { useEffect, useRef, useState } from 'react';
import { readInstalledUsage, usageWarnings, type UsageWarningLevels, type AgentUsage } from '../../integrations/usage.js';
import type { AcpAgent } from '../../integrations/acp-process.js';

const AGENTS: readonly AcpAgent[] = ['codex', 'agy'];
const WORKER_BUSY_RETRY_MS = 1_500;

function mergeOneReading(
  previous: readonly AgentUsage[] | undefined,
  agent: AcpAgent,
  reading: AgentUsage | undefined,
): AgentUsage[] {
  const list = previous ? [...previous] : [];
  const idx = list.findIndex(item => item.agent === agent);
  if (!reading) {
    if (idx >= 0) list.splice(idx, 1);
    return list;
  }
  const merged: AgentUsage = reading.error && idx >= 0 && list[idx]?.limits
    ? { ...reading, limits: list[idx]!.limits }
    : reading;
  if (idx >= 0) list[idx] = merged;
  else {
    list.push(merged);
    list.sort((a, b) => AGENTS.indexOf(a.agent) - AGENTS.indexOf(b.agent));
  }
  return list;
}

export function useUsage(project = process.cwd()) {
  const [usageProviders, setUsageProviders] = useState<AgentUsage[]>();
  const [usageWarning, setUsageWarning] = useState<string>();
  const warningLevels = useRef<Record<string, UsageWarningLevels>>({});
  const projectRef = useRef(project);
  projectRef.current = project;
  const mounted = useRef(true);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const inFlight = useRef(new Set<AcpAgent>());
  const queued = useRef(new Set<AcpAgent>());
  const retried = useRef(new Set<AcpAgent>());
  const retryTimers = useRef(new Map<AcpAgent, ReturnType<typeof setTimeout>>());
  const requestSeq = useRef(new Map<AcpAgent, number>());
  const refresh = useRef<() => void>(() => {});

  const updateWarnings = (readings: readonly AgentUsage[]) => {
    const messages = readings.flatMap(reading => {
      if (!reading.limits) return [];
      const warnings = usageWarnings(
        reading.limits,
        warningLevels.current[reading.agent] ?? {},
        reading.agent === 'codex' ? 'Codex' : 'AGY',
      );
      warningLevels.current[reading.agent] = warnings.levels;
      return warnings.messages;
    });
    if (messages.length) setUsageWarning(messages[0]);
    else if (Object.values(warningLevels.current).every(level => !level['5h'] && !level['7d'])) {
      setUsageWarning(undefined);
    }
  };

  useEffect(() => {
    mounted.current = true;
    const abort = new AbortController();
    abortRef.current = abort;

    const loadAgent = (agent: AcpAgent) => {
      if (!mounted.current) return;
      if (inFlight.current.has(agent)) {
        queued.current.add(agent);
        return;
      }
      inFlight.current.add(agent);
      const seq = (requestSeq.current.get(agent) ?? 0) + 1;
      requestSeq.current.set(agent, seq);
      const currentProject = projectRef.current;
      let streamed = false;

      const applyBatch = (readings: readonly AgentUsage[]) => {
        if (!mounted.current) return;
        setUsageProviders(previous => {
          const prevMap = new Map(previous?.map(item => [item.agent, item]));
          return readings.map(reading => reading.error && prevMap.get(reading.agent)?.limits
            ? { ...reading, limits: prevMap.get(reading.agent)!.limits }
            : reading);
        });
        updateWarnings(readings);
      };

      void readInstalledUsage(currentProject, abort.signal, {
        agents: [agent],
        onReading: (settledAgent, reading, info) => {
          streamed = true;
          if (!mounted.current || requestSeq.current.get(settledAgent) !== seq) return;
          if (info.workerBusy && !retried.current.has(settledAgent)) {
            retried.current.add(settledAgent);
            const existingTimer = retryTimers.current.get(settledAgent);
            if (existingTimer) clearTimeout(existingTimer);
            const timer = setTimeout(() => {
              retryTimers.current.delete(settledAgent);
              loadAgent(settledAgent);
            }, WORKER_BUSY_RETRY_MS);
            retryTimers.current.set(settledAgent, timer);
            return;
          }
          if (!info.workerBusy) retried.current.delete(settledAgent);
          setUsageProviders(previous => {
            const next = mergeOneReading(previous, settledAgent, reading);
            updateWarnings(next);
            return next;
          });
        },
      }).then(readings => {
        if (!mounted.current || streamed) return;
        // Compatibility path for mocked readInstalledUsage that resolves without invoking onReading.
        applyBatch(readings);
      }).catch(() => {
        if (!mounted.current || streamed) return;
        setUsageProviders(previous => {
          if (previous?.some(item => item.limits)) return previous;
          return [{ agent, error: 'Usage unavailable; check /agents' }];
        });
      }).finally(() => {
        inFlight.current.delete(agent);
        if (mounted.current && queued.current.delete(agent)) {
          loadAgent(agent);
        }
      });
    };

    const loadAll = () => {
      for (const agent of AGENTS) loadAgent(agent);
    };
    refresh.current = loadAll;
    loadAll();
    const timer = setInterval(loadAll, 60_000);
    return () => {
      mounted.current = false;
      abort.abort();
      clearInterval(timer);
      for (const retryTimer of retryTimers.current.values()) clearTimeout(retryTimer);
      retryTimers.current.clear();
    };
  }, []);

  const didMountProjectEffect = useRef(false);
  useEffect(() => {
    if (!didMountProjectEffect.current) {
      didMountProjectEffect.current = true;
      return;
    }
    // Switching project refreshes quota without clearing existing readings.
    refresh.current();
  }, [project]);

  return { usageProviders, usageWarning, refreshUsage: () => refresh.current() };
}
