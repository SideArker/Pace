import { useEffect, useRef, useState } from 'react';
import { readInstalledUsage, usageWarnings, type UsageWarningLevels, type AgentUsage } from '../../integrations/usage.js';

export function useUsage(project = process.cwd()) {
  const [usageProviders, setUsageProviders] = useState<AgentUsage[]>();
  const [usageWarning, setUsageWarning] = useState<string>();
  const warningLevels = useRef<Record<string, UsageWarningLevels>>({});
  const pending = useRef(false);
  const refresh = useRef<() => void>(() => {});
  useEffect(() => {
    let active = true;
    const abort = new AbortController();
    pending.current = false;
    setUsageProviders(undefined);
    const load = () => {
      if (pending.current) return;
      pending.current = true;
      void readInstalledUsage(project, abort.signal).then(readings => {
        if (active) {
          setUsageProviders(previous => readings.map(reading => reading.error ? { ...reading, limits: previous?.find(item => item.agent === reading.agent)?.limits } : reading));
          const messages = readings.flatMap(reading => {
            if (!reading.limits) return [];
            const warnings = usageWarnings(reading.limits, warningLevels.current[reading.agent] ?? {}, reading.agent === 'codex' ? 'Codex' : 'AGY');
            warningLevels.current[reading.agent] = warnings.levels;
            return warnings.messages;
          });
          if (messages.length) setUsageWarning(messages[0]);
          else if (Object.values(warningLevels.current).every(level => !level["5h"] && !level["7d"])) setUsageWarning(undefined);
        }
      }).catch(() => {
        if (active) setUsageProviders([{ agent: 'codex', error: 'Usage unavailable; check /agents' }]);
      }).finally(() => { if (active) pending.current = false; });
    };
    refresh.current = load;
    load();
    const timer = setInterval(load, 60_000);
    return () => { active = false; abort.abort(); clearInterval(timer); };
  }, [project]);
  return { usageProviders, usageWarning, refreshUsage: () => refresh.current() };
}
