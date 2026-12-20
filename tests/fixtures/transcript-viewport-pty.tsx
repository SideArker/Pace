import React, { useEffect, useRef, useState } from "react";
import { Box, Text, render, useInput, useStdout } from "ink";
import { TranscriptViewport, createTranscriptViewportState, type TranscriptViewportState } from "../../src/ui/layouts/TranscriptViewport.js";
import { FocusProvider } from "../../src/ui/input/index.js";
import type { Line } from "../../src/components/Transcript.js";

const lines: Line[] = Array.from({ length: 10 }, (_, index) => [
  { id: index * 2 + 1, role: "you" as const, text: `fixture-history-${index.toString().padStart(2, "0")}`, spaceBefore: false },
  { id: index * 2 + 2, role: "codex" as const, text: `fixture-reply-${index.toString().padStart(2, "0")}`, spaceBefore: false },
]).flat();
lines.push({
  id: 21,
  role: "codex",
  text: Array.from({ length: 48 }, (_, index) => `fixture-oversized-${index.toString().padStart(2, "0")}`).join("\n"),
  spaceBefore: false,
  streaming: true,
});

let instance: ReturnType<typeof render> | undefined;

function Probe() {
  const { stdout } = useStdout();
  const [history, setHistory] = useState(lines);
  const [viewport, setViewport] = useState(createTranscriptViewportState());
  const viewportRef = useRef(viewport);
  const streamed = useRef(0);
  const detachedWhileStreaming = useRef(false);
  const resumed = useRef(false);
  viewportRef.current = viewport;

  useEffect(() => {
    const timer = setInterval(() => {
      const id = ++streamed.current;
      setHistory(current => [...current, {
        id: 21 + id,
        role: "codex",
        text: `fixture-stream-chunk-${id.toString().padStart(2, "0")}`,
        spaceBefore: false,
        streaming: true,
      }]);
    }, 140);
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
    if (!key.ctrl || input !== "c") return;
    const result = {
      autoFollow: viewportRef.current.autoFollow,
      detachedWhileStreaming: detachedWhileStreaming.current,
      resumed: resumed.current,
      streamed: streamed.current,
    };
    instance?.unmount();
    setTimeout(() => {
      process.stdout.write(`WHEEL_FIXTURE_RESULT=${JSON.stringify(result)}\n`);
      process.exit(0);
    }, 80);
  });

  return (
    <Box flexDirection="column" height={stdout.rows ?? 24} overflowY="hidden">
      <TranscriptViewport
        lines={history}
        width={stdout.columns ?? 80}
        height={Math.max(1, (stdout.rows ?? 24) - 4)}
        tick={streamed.current}
        outputsExpanded={false}
        focused
        inputActive
        state={viewport}
        onStateChange={onViewportChange}
        onReturnToComposer={() => {}}
        showLogo={false}
      />
      <Text>FIXED_COMPOSER</Text>
      <Text>FIXED_DOCK</Text>
    </Box>
  );
}

instance = render(<FocusProvider><Probe /></FocusProvider>, {
  alternateScreen: true,
  exitOnCtrlC: false,
  patchConsole: false,
  maxFps: 25,
});
