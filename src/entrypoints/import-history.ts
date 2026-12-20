import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { PaceStore } from "../core/sessions.js";
import { importProductionHistory } from "../core/history-import.js";
import { resolvePaceHome } from "../shared/pace-home.js";

if (!process.env.PACE_HOME?.trim()) throw new Error("History import requires the isolated PACE_HOME set by bin/pace-overhaul");
const source = resolve(process.argv[2] ?? join(homedir(), ".pace"));
const result = await importProductionHistory(new PaceStore(resolvePaceHome()), source);
if (result.imported || result.invalid || result.conflicts || result.artifactsMissing) {
  console.log(`Pace history snapshot: imported ${result.imported}, kept ${result.alreadyPresent} existing, invalid ${result.invalid}, conflicts ${result.conflicts}, artifacts copied ${result.artifactsCopied}, missing ${result.artifactsMissing}.`);
  console.log("Imported conversations retain IDs, projects, titles and transcript; production locks and native ACP sessions are not copied.");
}
