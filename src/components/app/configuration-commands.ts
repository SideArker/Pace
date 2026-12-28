import type { Dispatch, SetStateAction } from "react";
import type { Config } from "../../shared/types.js";
import type { PaceStore } from "../../core/sessions.js";
import { existingFolder } from "../../core/system/folders.js";
import { configuredSkills, defaultSkillFolder, enabledSkills, validSkillName, type Skill } from "../../core/system/skills.js";
import type { TransientNotice } from "../../ui/features/TransientNoticeBar.js";
import type { Line } from "../Transcript.js";

const folderArgument = (value: string) => value.trim().replace(/^(?:"(.*)"|'(.*)')$/, (_match, double: string | undefined, single: string | undefined) => double ?? single ?? value);

type ConfigurationOptions = {
  config: Config;
  skills: Skill[];
  store: PaceStore;
  setConfig: Dispatch<SetStateAction<Config | undefined>>;
  setSkills: Dispatch<SetStateAction<Skill[]>>;
  changeAutoLaunch: (name?: string, toggle?: boolean) => Promise<void>;
  add: (role: Line["role"], text: string) => void;
  notify?: (severity: TransientNotice["severity"], text: string, sessionId?: string) => void;
  sessionId?: string;
};

export async function configureCommand(command: string, parts: string[], {
  config, skills, store, setConfig, setSkills, changeAutoLaunch, add, notify, sessionId,
}: ConfigurationOptions) {
  const showToast = (severity: TransientNotice["severity"], text: string) => {
    if (notify) notify(severity, text, sessionId);
    else add("info", text);
  };
  if (command === "/skills") {
    try {
      if (parts[0] === "auto") {
        if (parts.length !== 2) { add("error", "Use /skills auto <name|off>."); return; }
        if (parts[1] === "off") { await changeAutoLaunch(); return; }
        const found = skills.find(skill => skill.name.toLowerCase() === parts[1]!.toLowerCase());
        if (!found) { add("error", `Unknown skill: ${parts[1]}. Use /skills to refresh discovery.`); return; }
        if (!enabledSkills(skills, config).includes(found)) { add("error", `Skill is disabled: ${found.name}.`); return; }
        if (!validSkillName(found.name)) { add("error", `Skill name cannot be used for ON-LAUNCH: ${found.name}.`); return; }
        await changeAutoLaunch(found.name);
        return;
      }
      if (parts.join(" ") === "off") {
        const updated = { ...config, skillFolder: null };
        await store.saveConfig(updated);
        setConfig(updated);
        setSkills([]);
        showToast("success", "Skill folder disabled.");
        return;
      }
      if (parts[0] === "enable" || parts[0] === "disable") {
        const name = parts[1];
        const found = skills.find(skill => skill.name === name);
        if (!found || parts.length !== 2) { add("error", "Use /skills enable <name> or /skills disable <name> with a discovered skill."); return; }
        const disabledSkills = parts[0] === "disable"
          ? [...new Set([...(config.disabledSkills ?? []), name!])]
          : (config.disabledSkills ?? []).filter(item => item !== name);
        const updated = { ...config, disabledSkills };
        await store.saveConfig(updated);
        setConfig(updated);
        showToast("success", `${name} ${parts[0] === "disable" ? "disabled" : "enabled"}.`);
        return;
      }
      const folder = parts.join(" ") === "default" ? undefined
        : parts.length ? await existingFolder(folderArgument(parts.join(" "))) : config.skillFolder;
      const updated = parts.length ? { ...config, skillFolder: folder } : config;
      const found = await configuredSkills(updated);
      if (parts.length) { await store.saveConfig(updated); setConfig(updated); }
      setSkills(found);
      add("info", found.length
        ? found.map(skill => `/${skill.name} ${updated.disabledSkills?.includes(skill.name) ? "(disabled)" : "(enabled)"} · ${skill.description}`).join("\n")
        : `No skills found in ${folder === null ? "the disabled skill folder" : folder ?? defaultSkillFolder()}.`);
    } catch (error) { add("error", `Could not discover skills: ${String(error)}`); }
    return;
  }
}
