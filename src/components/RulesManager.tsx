import { useEffect, useRef, useState } from "react";
import { Box, Text } from "ink";
import { matchesKeybinding, useFocusScope, useScopedInput } from "../ui/input/index.js";
import { basename } from "node:path";
import { useTheme } from "../shared/colors.js";
import { rulesService, type RuleFile } from "../core/rules.js";
import { Divider, StatusBadge } from "../ui/primitives/index.js";
import { computeManagerShellLayout, ManagerList, ManagerShell, type ManagerNavItem } from "../ui/layouts/ManagerShell.js";
import { Composer } from "./Composer.js";

export function RulesManager({ project, width, height, onClose, onMemory, onNewConversation, service = rulesService }: {
  project: string; width: number; height: number; onClose: () => void; onMemory: () => void;
  onNewConversation: () => Promise<void>; service?: typeof rulesService;
}) {
  const theme = useTheme();
  const [files, setFiles] = useState<RuleFile[]>([]);
  const [index, setIndex] = useState(0);
  const [editing, setEditing] = useState<RuleFile>();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const mounted = useRef(false);
  const saving = useRef(false);
  useEffect(() => {
    mounted.current = true;
    void service.load(project).then(value => {
      if (mounted.current) {
        setFiles(value);
        setIndex(Math.max(0, value.findIndex(file => file.scope === "Project" && basename(file.path) === "AGENTS.md")));
      }
    })
      .catch(failure => { if (mounted.current) setError(String(failure)); })
      .finally(() => { if (mounted.current) setBusy(false); });
    return () => { mounted.current = false; };
  }, [project, service]);

  const choices = [
    ...files.map(file => `${file.scope} · ${basename(file.path)} · ${file.error ? "unavailable" : file.shadowedBy ? "overridden" : file.content === null ? "create" : file.content.trim() ? "present" : "empty"}`),
    "Open Memory",
    "New conversation",
    "Close",
  ];
  const selected = editing ?? files[index];
  const save = async () => {
    if (!editing || saving.current) return;
    saving.current = true; setBusy(true); setError("");
    try {
      await service.save(editing, draft);
      if (mounted.current) {
        setFiles(value => value.map(file => file.path === editing.path ? { ...file, content: draft } : file));
        setEditing(undefined);
        setMessage("Saved. Start a new conversation to load the updated rules. Running agents keep their existing context.");
      }
      const updated = await service.load(project);
      if (mounted.current) setFiles(updated);
    } catch (failure) { if (mounted.current) setError(String(failure)); }
    finally { saving.current = false; if (mounted.current) setBusy(false); }
  };

  useFocusScope("manager");
  useScopedInput((input, key) => {
    if (busy) return false;
    if (key.escape) { if (editing) { setEditing(undefined); setError(""); } else onClose(); return true; }
    if (editing) {
      if (matchesKeybinding("manager.save", input, key)) { void save(); return true; }
      return false;
    }
    if (matchesKeybinding("manager.close", input, key)) { onClose(); return true; }
    if (key.upArrow || key.downArrow || key.tab) {
      setIndex(value => (value + (key.upArrow || key.shift ? -1 : 1) + choices.length) % choices.length);
      setError("");
      return true;
    }
    if (!key.return) return false;
    if (selected) {
      if (selected.error) setError(selected.error);
      else { setEditing(selected); setDraft(selected.content ?? ""); setMessage(""); }
    } else if (index === files.length) onMemory();
    else if (index === files.length + 1) {
      setBusy(true);
      void onNewConversation().catch(failure => { if (mounted.current) setError(String(failure)); }).finally(() => { if (mounted.current) setBusy(false); });
    } else onClose();
    return true;
  }, { scope: editing ? "composer" : "manager", priority: 60 });

  const layout = computeManagerShellLayout(width, height, {
    hasActions: Boolean(error || message || editing),
  });
  const detailWidth = Math.max(12, layout.detailWidth);
  const compact = height < 16;

  const navItems: ManagerNavItem[] = [
    ...files.map((file, idx) => ({
      id: `${idx}-${file.path}`,
      label: `${file.scope} · ${basename(file.path)}`,
      subtitle: layout.compact ? undefined : (file.error ? "unavailable" : file.shadowedBy ? "overridden" : file.content === null ? "create" : file.content.trim() ? "present" : "empty"),
      badge: file.shadowedBy ? "overridden" : file.error ? "err" : undefined,
      badgeTone: file.shadowedBy ? "warning" as const : file.error ? "error" as const : undefined,
    })),
    { id: "__memory__", label: "Open Memory" },
    { id: "__new__", label: "New conversation" },
    { id: "__close__", label: "Close" },
  ];

  const detail = (
    <Box flexDirection="column" width={detailWidth} minHeight={0} overflowY="hidden">
      <Box flexDirection="row" justifyContent="space-between" width={detailWidth} flexShrink={0}>
        <Text color={theme.accent} bold wrap="truncate-end">
          {selected ? `Agent instructions · ${basename(selected.path)}` : "Rules · AGENTS.md"}
        </Text>
        <StatusBadge label="Codex only" tone="muted" />
      </Box>
      {selected ? <Text color={theme.muted} wrap={compact ? "truncate" : "wrap"}>{selected.path}</Text> : null}
      <Divider width={detailWidth} />
      {selected?.shadowedBy ? (
        <Text color={theme.warning} wrap={compact ? "truncate" : "wrap"}>
          Overridden by {selected.shadowedBy}. Edit the override to change the selected guidance.
        </Text>
      ) : null}
      {editing ? (
        <Box flexDirection="column" flexGrow={1} minHeight={0}>
          <Composer
            key={editing.path}
            value={draft}
            onChange={setDraft}
            onSubmit={() => {}}
            history={[]}
            disabled={busy}
            shellMode={false}
            multiline
            placeholder="Write instructions…"
            onComplete={() => {}}
            width={detailWidth}
            maxRows={Math.max(1, layout.bodyHeight - 4)}
          />
        </Box>
      ) : (
        <Box flexDirection="column" flexGrow={1} minHeight={0} overflowY="hidden">
          {!compact ? (
            <>
              <Text wrap="wrap">Global rules apply across Codex projects. Project rules apply along the path from the Git root to this working directory. AGY manages its own rules separately.</Text>
              <Text color={theme.muted} wrap="wrap">A non-empty AGENTS.override.md takes precedence over AGENTS.md in the same directory.</Text>
            </>
          ) : null}
          {message ? (
            <Text color={theme.secondary} wrap={compact ? "truncate" : "wrap"}>{message}</Text>
          ) : selected?.content && !compact ? (
            <Text dimColor wrap="wrap">
              {selected.content.split("\n").slice(0, Math.max(1, layout.bodyHeight - 6)).join("\n")}
            </Text>
          ) : !layout.split && busy ? (
            <Text>Loading rules…</Text>
          ) : null}
        </Box>
      )}
    </Box>
  );

  return (
    <ManagerShell
      title="Settings"
      breadcrumb="Rules · AGENTS.md"
      backLabel="Esc Back"
      width={width}
      height={height}
      navTitle="RULE FILES"
      loading={busy && !files.length ? "Loading rules…" : undefined}
      nav={
        <ManagerList
          items={navItems}
          selectedIndex={index}
          width={layout.navWidth - 1}
          maxRows={layout.bodyHeight - 1}
          focused={!editing}
        />
      }
      detail={detail}
      pane={editing || !choices.length ? "detail" : "nav"}
      focusPane={editing ? "detail" : "nav"}
      error={error || undefined}
      footer={editing ? "Enter ↵ · Ctrl+S save · Esc discard" : "↑/↓ choose · Enter open · Esc close"}
    />
  );
}
