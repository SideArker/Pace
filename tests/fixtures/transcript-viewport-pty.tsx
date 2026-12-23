import { BatchedStatic } from "../../src/components/BatchedStatic.js";
import React, { useEffect, useRef, useState } from "react";
import { monitorEventLoopDelay, PerformanceObserver, performance } from "node:perf_hooks";
import { Box, Text, render, useInput, useStdout } from "ink";
import { Transcript } from "../../src/components/Transcript.js";
import { ConversationPicker } from "../../src/components/ConversationPicker.js";
import type { ConversationChoice } from "../../src/components/conversation-menu-utils.js";
import { TranscriptViewport, createTranscriptViewportState, type TranscriptViewportState } from "../../src/ui/layouts/TranscriptViewport.js";
import { FocusProvider } from "../../src/ui/input/index.js";
import type { Line } from "../../src/components/Transcript.js";

const profileRecords = Math.max(10, Math.min(50_000, Number(process.env.PACE_PROFILE_RECORDS) || 10));
const profileBlockRows = Math.max(48, Math.min(100_000, Number(process.env.PACE_PROFILE_BLOCK_ROWS) || 48));
const profileStreamMs = Math.max(10, Math.min(5_000, Number(process.env.PACE_PROFILE_STREAM_MS) || 140));
const profileMode = process.env.PACE_PROFILE_MODE === "inline" || process.env.PACE_PROFILE_MODE === "picker"
  ? process.env.PACE_PROFILE_MODE
  : "fullscreen";
const profileShape = process.env.PACE_PROFILE_SHAPE === "fixed" ? "fixed" : "growing";
const profileConversationCount = Math.max(1, Math.min(10_000, Number(process.env.PACE_PROFILE_CONVERSATIONS) || 508));
const profileMemoryStart = process.memoryUsage();
const profileCpuStart = process.cpuUsage();
const loopDelay = monitorEventLoopDelay({ resolution: 10 });
loopDelay.enable();
let gcCount = 0;
let gcDurationMs = 0;
const gcObserver = new PerformanceObserver(entries => {
  for (const entry of entries.getEntries()) {
    gcCount += 1;
    gcDurationMs += entry.duration;
  }
});
gcObserver.observe({ entryTypes: ["gc"] });
const diagnostics: Array<{
  seconds: number;
  rssBytes: number;
  heapUsedBytes: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  eventLoopP95Ms: number;
  eventLoopMaxMs: number;
  gcCount: number;
  gcDurationMs: number;
}> = [];
const profileStarted = performance.now();
let sampledGcCount = 0;
let sampledGcDurationMs = 0;
const sampleDiagnostics = () => {
  const memory = process.memoryUsage();
  const cpu = process.cpuUsage(profileCpuStart);
  diagnostics.push({
    seconds: Math.round((performance.now() - profileStarted) / 1_000),
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    cpuUserMs: cpu.user / 1_000,
    cpuSystemMs: cpu.system / 1_000,
    eventLoopP95Ms: Number(loopDelay.percentile(95)) / 1e6,
    eventLoopMaxMs: Number(loopDelay.max) / 1e6,
    gcCount: gcCount - sampledGcCount,
    gcDurationMs: gcDurationMs - sampledGcDurationMs,
  });
  sampledGcCount = gcCount;
  sampledGcDurationMs = gcDurationMs;
  loopDelay.reset();
};
const diagnosticTimer = setInterval(sampleDiagnostics, 10_000);

const lines: Line[] = profileMode === "picker" ? [] : Array.from({ length: profileRecords }, (_, index) => [
  { id: index * 2 + 1, role: "you" as const, text: `fixture-history-${index.toString().padStart(2, "0")}`, spaceBefore: false },
  { id: index * 2 + 2, role: "codex" as const, text: `fixture-reply-${index.toString().padStart(2, "0")}`, spaceBefore: false },
]).flat();
const largeBlockId = lines.length + 1;
if (profileMode !== "picker") lines.push({
  id: largeBlockId,
  role: "codex",
  text: Array.from({ length: profileBlockRows }, (_, index) => `fixture-oversized-${index}`).join("\n"),
  spaceBefore: false,
  streaming: true,
});
const streamTailId = lines.length + 1;
if (profileMode !== "picker") lines.push({
  id: streamTailId,
  role: "codex",
  text: "fixture-stream-update-000000",
  spaceBefore: false,
  streaming: true,
});
const staticHistory = profileMode === "inline" ? lines.slice(0, -2) : [];
const initialLiveLines = profileMode === "inline" ? lines.slice(-2) : lines;
const choices: ConversationChoice[] = Array.from({ length: profileConversationCount }, (_, index) => ({
  id: `saved-${index}`,
  section: "saved",
  sectionTitle: "Fixture project",
  projectPath: "/fixture/project",
  title: `Saved conversation ${index}`,
  prompt: `Saved conversation ${index}`,
  state: "ready",
}));

let instance: ReturnType<typeof render> | undefined;

function Probe() {
  const { stdout } = useStdout();
  const [history, setHistory] = useState(initialLiveLines);
  const historyRef = useRef(history);
  const [linesRevision, setLinesRevision] = useState(1);
  const [linesChangedFrom, setLinesChangedFrom] = useState(0);
  const [viewport, setViewport] = useState(() => {
    const initial = createTranscriptViewportState();
    if (profileMode === "fullscreen" && (profileRecords > 10 || profileBlockRows > 48)) {
      initial.autoFollow = false;
      initial.anchorBlockKey = `id:${largeBlockId}`;
      initial.anchorLineOffset = Math.floor(profileBlockRows / 2);
    }
    return initial;
  });
  const [inputAck, setInputAck] = useState(0);
  const inputAckRef = useRef(0);
  const [pickerIndex, setPickerIndex] = useState(Math.floor(profileConversationCount / 2));
  const viewportRef = useRef(viewport);
  const streamed = useRef(0);
  const detachedWhileStreaming = useRef(false);
  const resumed = useRef(false);
  viewportRef.current = viewport;

  useEffect(() => {
    if (profileMode === "picker") return;
    const timer = setInterval(() => {
      const id = ++streamed.current;
      const current = historyRef.current;
      const changedFrom = profileShape === "fixed" ? current.length - 1 : current.length;
      const streamedLine = {
        id: profileShape === "fixed" ? streamTailId : streamTailId + id,
        role: "codex" as const,
        text: `fixture-stream-update-${id.toString().padStart(6, "0")}`,
        spaceBefore: false,
        streaming: true,
      };
      const next = profileShape === "fixed"
        ? [...current.slice(0, -1), streamedLine]
        : [...current, streamedLine];
      historyRef.current = next;
      setHistory(next);
      setLinesChangedFrom(changedFrom);
      setLinesRevision(value => value + 1);
    }, profileStreamMs);
    return () => clearInterval(timer);
  }, []);

  const onViewportChange = (update: (previous: TranscriptViewportState) => TranscriptViewportState) => {
    setViewport(previous => {
      const next = update(previous);
      if (!next.autoFollow && streamed.current > 0) detachedWhileStreaming.current = true;
      if (!previous.autoFollow && next.autoFollow) resumed.current = true;
      return next;
    });
  };

  useInput((input, key) => {
    if (input === "p" && !key.ctrl) {
      inputAckRef.current += 1;
      setInputAck(inputAckRef.current);
      if (profileMode === "picker") setPickerIndex(value => (value + 1) % profileConversationCount);
      return;
    }
    if (!key.ctrl || input !== "c") return;
    clearInterval(diagnosticTimer);
    sampleDiagnostics();
    loopDelay.disable();
    gcObserver.disconnect();
    const result = {
      autoFollow: viewportRef.current.autoFollow,
      detachedWhileStreaming: detachedWhileStreaming.current,
      resumed: resumed.current,
      streamed: streamed.current,
      inputAcks: inputAckRef.current,
      diagnostics,
      gcTotals: { count: gcCount, durationMs: gcDurationMs },
      memoryBytes: {
        rssStart: profileMemoryStart.rss,
        rssEnd: process.memoryUsage().rss,
        heapStart: profileMemoryStart.heapUsed,
        heapEnd: process.memoryUsage().heapUsed,
      },
    };
    instance?.unmount();
    setTimeout(() => {
      process.stdout.write(`WHEEL_FIXTURE_RESULT=${JSON.stringify(result)}\n`);
      process.exit(0);
    }, 80);
  });

  return (
    <Box flexDirection="column" height={stdout.rows ?? 24} overflowY="hidden">
      {profileMode === "picker" ? (
        <ConversationPicker
          choices={choices}
          activeId={choices[0]?.id}
          selectedIndex={pickerIndex}
          focused
          width={stdout.columns ?? 80}
          maxItems={10}
          maxHeight={Math.max(1, (stdout.rows ?? 24) - 4)}
        />
      ) : profileMode === "fullscreen" ? (
        <TranscriptViewport
          lines={history}
          linesRevision={linesRevision}
          linesChangedFrom={linesChangedFrom}
          width={stdout.columns ?? 80}
          height={Math.max(1, (stdout.rows ?? 24) - 4)}
          outputsExpanded={false}
          focused
          inputActive
          state={viewport}
          onStateChange={onViewportChange}
          onReturnToComposer={() => {}}
          showLogo={false}
        />
      ) : (
        <>
          <BatchedStatic items={staticHistory}>{line => <Text key={line.id}>{line.text}</Text>}</BatchedStatic>
          <Transcript
            lines={history}
            linesRevision={linesRevision}
            linesChangedFrom={linesChangedFrom}
            outputsExpanded={false}
            detailsExpanded={false}
            livePreview
            width={stdout.columns ?? 80}
            maxRows={Math.max(1, (stdout.rows ?? 24) - 4)}
          />
        </>
      )}
      <Text>FIXED_COMPOSER</Text>
      <Text>FIXED_DOCK</Text>
      <Text>TUI_READY_{profileRecords}_{profileBlockRows}</Text>
      <Text>TUI_INPUT_ACK_{inputAck}</Text>
    </Box>
  );
}

instance = render(<FocusProvider><Probe /></FocusProvider>, {
  alternateScreen: true,
  exitOnCtrlC: false,
  patchConsole: false,
  maxFps: 25,
});
