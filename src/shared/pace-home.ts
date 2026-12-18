import { homedir } from "node:os";
import { join } from "node:path";

/** Resolve Pace's storage and configuration base directory, honoring explicit overrides and PACE_HOME. */
export function resolvePaceHome(baseDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = baseDir?.trim() || env.PACE_HOME?.trim();
  return configured || join(homedir(), ".pace");
}
