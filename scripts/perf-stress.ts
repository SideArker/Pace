import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { ActiveActivityIndex } from "../src/components/active-activity-index.js";
import { TranscriptHistory } from "../src/components/transcript-history.js";
import type { Line } from "../src/components/Transcript.js";
import {
  buildViewportSlice,
  TranscriptProjectionCache,
  TranscriptViewportCache,
} from "../src/ui/features/transcript-projection.js";

function argument(name: string, fallback: number): number {
  const value = process.argv.find(item => item.startsWith(`--${name}=`))?.slice(name.length + 3);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`--${name} must be a finite number`);
  return parsed;
}

function percentile(samples: number[], fraction: number): number {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)]!;
}

function maximum(samples: number[]): number {
  return samples.reduce((max, value) => Math.max(max, value), 0);
}

function createSession(id: number, records: number) {
  const lines: Line[] = Array.from({ length: records + 1 }, (_, index) => ({
    id: id * 1_000_000 + index,
    role: index === records ? "codex" : index % 2 ? "codex" : "you",
    sourceId: index === records ? `stream-${id}` : undefined,
    text: index === records ? "Streaming response 0" : `Settled fixture message ${index}`,
    spaceBefore: index > 0,
    ...(index === records ? { streaming: true } : {}),
  }));
  const history = new TranscriptHistory();
  history.update(lines);
  const projection = new TranscriptProjectionCache();
  const projected = projection.project(lines, { includeHeader: true });
  const viewport = new TranscriptViewportCache();
  const measureOptions = { livePreview: true };
  buildViewportSlice(projected.blocks, 80, 20, { autoFollow: true, anchorLineOffset: 0 }, measureOptions, viewport, projected.revision, projected.changedBlockIndex);
  const activity = new ActiveActivityIndex();
  activity.update(lines, 1, 0);
  return { lines, history, projection, viewport, activity, revision: 1 };
}

if (process.argv.includes("--help")) {
  console.log("npm run perf:stress -- --duration-seconds=60 --events-per-second=100 --records=10000");
  console.log("Synthetic two-session transcript data-path diagnostic; it does not exercise ACP or React/Ink rendering.");
} else {
  const durationSeconds = argument("duration-seconds", 60);
  const eventsPerSecond = argument("events-per-second", 100);
  const records = argument("records", 10_000);
  if (durationSeconds < 0.1 || durationSeconds > 3_600) throw new Error("--duration-seconds must be between 0.1 and 3600");
  if (eventsPerSecond < 1 || eventsPerSecond > 1_000) throw new Error("--events-per-second must be between 1 and 1000");
  if (!Number.isInteger(records) || records < 1 || records > 100_000) throw new Error("--records must be an integer from 1 to 100000");

  const sessions = [createSession(1, records), createSession(2, records)];
  const work = sessions.map(session => ({
    history: session.history.processedLineCount,
    projection: session.projection.processedLineCount,
    measurement: session.viewport.measurementCount,
    activity: session.activity.processedLineCount,
  }));
  const samples: number[] = [];
  const scheduleLag: number[] = [];
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  const memoryStart = process.memoryUsage();
  const started = performance.now();
  const count = Math.floor(durationSeconds * eventsPerSecond);
  if (count < 1) throw new Error("The workload must schedule at least one event");
  loopDelay.enable();

  for (let event = 0; event < count; event += 1) {
    const deadline = started + event * 1_000 / eventsPerSecond;
    const wait = deadline - performance.now();
    if (wait > 0) await sleep(wait);
    const actualStart = performance.now();
    scheduleLag.push(actualStart - deadline);
    const session = sessions[event % sessions.length]!;
    const changedFrom = session.lines.length - 1;
    const next = [...session.lines];
    next[changedFrom] = { ...next[changedFrom]!, text: `Streaming response ${event + 1}`, streaming: true };
    session.lines = next;
    session.revision += 1;
    session.history.update(next);
    const projected = session.projection.project(next, { includeHeader: true }, changedFrom);
    const slice = buildViewportSlice(
      projected.blocks,
      80,
      20,
      { autoFollow: true, anchorLineOffset: 0 },
      { livePreview: true },
      session.viewport,
      projected.revision,
      projected.changedBlockIndex,
    );
    session.activity.update(next, session.revision, changedFrom);
    if (slice.blocks.length > 20) throw new Error("Viewport work exceeded the configured 20-row window");
    samples.push(performance.now() - actualStart);
  }

  const remaining = started + durationSeconds * 1_000 - performance.now();
  if (remaining > 0) await sleep(remaining);
  loopDelay.disable();
  const memoryEnd = process.memoryUsage();
  const eventCount = count;
  const total = sessions.reduce((result, session, index) => ({
    historyLinesScanned: result.historyLinesScanned + session.history.processedLineCount - work[index]!.history,
    projectionLinesProcessed: result.projectionLinesProcessed + session.projection.processedLineCount - work[index]!.projection,
    blocksMeasured: result.blocksMeasured + session.viewport.measurementCount - work[index]!.measurement,
    activityLinesVisited: result.activityLinesVisited + session.activity.processedLineCount - work[index]!.activity,
  }), { historyLinesScanned: 0, projectionLinesProcessed: 0, blocksMeasured: 0, activityLinesVisited: 0 });

  console.log(JSON.stringify({
    suite: "P06.5 synthetic transcript data-path diagnostic",
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
    workload: { recordsPerSession: records, sessions: sessions.length, eventsPerSecondTotal: eventsPerSecond, durationSeconds, terminalWidth: 80, viewportRows: 20 },
    results: {
      events: eventCount,
      handlerLatencyMs: { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95), max: maximum(samples) },
      scheduleLagMs: { p95: percentile(scheduleLag, 0.95), max: maximum(scheduleLag) },
      eventLoopDelayMs: { p50: Number(loopDelay.percentile(50)) / 1e6, p95: Number(loopDelay.percentile(95)) / 1e6, max: Number(loopDelay.max) / 1e6 },
      dataPathWork: { ...total, lineReferencesCopied: eventCount * (records + 1) },
      memoryBytes: { rssStart: memoryStart.rss, rssEnd: memoryEnd.rss, heapStart: memoryStart.heapUsed, heapEnd: memoryEnd.heapUsed },
    },
    limitations: ["Synthetic transcript data only; no ACP adapter, React/Ink renderer, terminal input-to-visible latency, real scroll/resize, or large single-block rendering."],
  }, null, 2));
}
