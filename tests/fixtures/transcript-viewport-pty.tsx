import React, { useEffect, useRef, useState } from "react";
import { Box, Text, render, useInput, useStdout } from "ink";
import { TranscriptViewport, createTranscriptViewportState, type TranscriptViewportState } from "../../src/ui/layouts/TranscriptViewport.js";
import { FocusProvider } from "../../src/ui/input/index.js";
import type { Line } from "../../src/components/Transcript.js";

const initialLines: Line[] = Array.from({ length: 10 }, (_, index) => [
  { id: index * 2 + 1, role: "you" as const, text: `fixture-history-${index.toString().padStart(2, "0")}`, spaceBefore: false },
  { id: index * 2 + 2, role: "codex" as const, text: `fixture-reply-${index.toString().padStart(2, "0")}`, spaceBefore: false },
]).flat();
initialLines.push({ id: 21, role: "codex", text: Array.from({ length: 48 }, (_, index) => `fixture-oversized-${index}`).join("\n"), spaceBefore: false, streaming: true });
initialLines.push({ id: 22, role: "codex", text: "fixture-stream-update-000000", spaceBefore: false, streaming: true });
let instance: ReturnType<typeof render>;

function Probe() {
  const { stdout } = useStdout();
  const [history, setHistory] = useState(initialLines);
  const historyRef = useRef(history);
  const [revision, setRevision] = useState(1);
  const [changedFrom, setChangedFrom] = useState(0);
  const [viewport, setViewport] = useState(createTranscriptViewportState);
  const viewportRef = useRef(viewport);
  const streamed = useRef(0);
  const detached = useRef(false);
  const resumed = useRef(false);
  viewportRef.current = viewport;

  useEffect(() => {
    const timer = setInterval(() => {
      const id = ++streamed.current;
      const current = historyRef.current;
      historyRef.current = [...current, { id: 22 + id, role: "codex", text: `fixture-stream-update-${id.toString().padStart(6, "0")}`, spaceBefore: false, streaming: true }];
      setHistory(historyRef.current);
      setChangedFrom(current.length);
      setRevision(value => value + 1);
    }, 140);
    return () => clearInterval(timer);
  }, []);

  const onViewportChange = (update: (previous: TranscriptViewportState) => TranscriptViewportState) => {
    setViewport(previous => {
      const next = update(previous);
      if (!next.autoFollow && streamed.current > 0) detached.current = true;
      if (!previous.autoFollow && next.autoFollow) resumed.current = true;
      return next;
    });
  };
  useInput((input, key) => {
    if (!key.ctrl || input !== "c") return;
    const result = { autoFollow: viewportRef.current.autoFollow, detachedWhileStreaming: detached.current, resumed: resumed.current, streamed: streamed.current };
    instance.unmount();
    setTimeout(() => { process.stdout.write(`WHEEL_FIXTURE_RESULT=${JSON.stringify(result)}\n`); process.exit(0); }, 80);
  });
  return <Box flexDirection="column" height={stdout.rows ?? 24} overflowY="hidden">
    <TranscriptViewport lines={history} linesRevision={revision} linesChangedFrom={changedFrom}
      width={stdout.columns ?? 80} height={Math.max(1, (stdout.rows ?? 24) - 4)}
      outputsExpanded={false} focused inputActive state={viewport} onStateChange={onViewportChange}
      onReturnToComposer={() => {}} showLogo={false} />
    <Text>FIXED_COMPOSER</Text>
    <Text>FIXED_DOCK</Text>
  </Box>;
}
instance = render(<FocusProvider><Probe /></FocusProvider>, { alternateScreen: true, exitOnCtrlC: false, patchConsole: false, maxFps: 60 });
