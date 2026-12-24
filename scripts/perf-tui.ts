import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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

const resize = !process.argv.includes("--no-resize");
const rawReport = process.argv.find(item => item.startsWith("--raw-report="))?.slice("--raw-report=".length);
const records = argument("records", 10_000);
const blockRows = argument("block-rows", 10_000);
const durationSeconds = argument("duration-seconds", 30);
const samples = argument("samples", 20);
const rows = argument("rows", 28);
const cols = argument("cols", 100);
const streamMs = argument("stream-ms", 100);
const mode = process.argv.find(item => item.startsWith("--mode="))?.slice("--mode=".length) ?? "fullscreen";
const shape = process.argv.find(item => item.startsWith("--shape="))?.slice("--shape=".length) ?? "growing";
const conversations = argument("conversations", 527);
const maxFps = argument("max-fps", 60);
const idleSeconds = argument("idle-seconds", 0);
if (!Number.isInteger(records) || records < 10 || records > 50_000) throw new Error("--records must be from 10 to 50000");
if (!Number.isInteger(blockRows) || blockRows < 48 || blockRows > 100_000) throw new Error("--block-rows must be from 48 to 100000");
if (!Number.isFinite(durationSeconds) || durationSeconds < 1 || durationSeconds > 3_600) throw new Error("--duration-seconds must be from 1 to 3600");
if (!Number.isInteger(samples) || samples < 1 || samples > 100) throw new Error("--samples must be from 1 to 100");
if (!Number.isInteger(rows) || rows < 12 || rows > 120 || !Number.isInteger(cols) || cols < 60 || cols > 240) throw new Error("Terminal dimensions must be at least 60 × 12 and at most 240 × 120");
if (!Number.isInteger(streamMs) || streamMs < 10 || streamMs > 5_000) throw new Error("--stream-ms must be from 10 to 5000");
if (!["fullscreen", "inline", "picker", "full-app-fullscreen", "full-app-inline"].includes(mode)) throw new Error("--mode must be fullscreen, inline, picker, full-app-fullscreen, or full-app-inline");
if (shape !== "fixed" && shape !== "growing") throw new Error("--shape must be fixed or growing");
if (!Number.isInteger(conversations) || conversations < 1 || conversations > 10_000) throw new Error("--conversations must be from 1 to 10000");
if (!Number.isInteger(maxFps) || maxFps < 10 || maxFps > 120) throw new Error("--max-fps must be from 10 to 120");
if (!Number.isFinite(idleSeconds) || idleSeconds < 0 || idleSeconds > 60) throw new Error("--idle-seconds must be from 0 to 60");

const home = await mkdtemp(join(tmpdir(), "pace-perf-tui-"));
const fixture = resolve(process.cwd(), "tests/fixtures/transcript-viewport-pty.tsx");
const python = String.raw`
import fcntl, json, os, pty, re, secrets, select, signal, struct, subprocess, sys, termios, time

node, fixture, home, rows, cols, records, block_rows, duration, sample_count, stream_ms, mode, shape, conversations, max_fps, idle_seconds, node_version, platform, arch, resize_enabled = sys.argv[1:]
rows, cols, records, block_rows = map(int, (rows, cols, records, block_rows))
conversations, max_fps = int(conversations), int(max_fps)
duration, sample_count, stream_ms, idle_seconds = float(duration), int(sample_count), int(stream_ms), float(idle_seconds)
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
env = os.environ.copy()
env["HOME"] = home
env["PACE_HOME"] = os.path.join(home, ".pace")
env["PACE_PROFILE_RECORDS"] = str(records)
env["PACE_PROFILE_BLOCK_ROWS"] = str(block_rows)
env["PACE_PROFILE_STREAM_MS"] = str(stream_ms)
env["PACE_PROFILE_MODE"] = mode
env["PACE_PROFILE_SHAPE"] = shape
env["PACE_PROFILE_CONVERSATIONS"] = str(conversations)
env["PACE_MAX_FPS"] = str(max_fps)
env["PACE_PROFILE_IDLE_SECONDS"] = str(idle_seconds)
env["TERM"] = "xterm-256color"
for key in list(env):
    if any(secret in key.upper() for secret in ("TOKEN", "SECRET", "PASSWORD", "API_KEY", "ACCESS_KEY", "CREDENTIAL")):
        env.pop(key, None)
for key in ("CI", "GITHUB_ACTIONS", "CONTINUOUS_INTEGRATION"):
    env.pop(key, None)
proc = subprocess.Popen([node, "--import", "tsx", fixture], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True, start_new_session=True)
os.close(slave)
tail = ""
captured_result = ""
capturing_result = False
result_probe = ""
ansi = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\\\)")
def visible(): return tail
def read_for(seconds):
    global tail, captured_result, capturing_result, result_probe
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        ready, _, _ = select.select([master], [], [], min(0.05, max(0, deadline - time.monotonic())))
        if master in ready:
            try: data = os.read(master, 65536)
            except OSError: return
            if not data: return
            clean = ansi.sub("", data.decode("utf-8", "replace"))
            tail = (tail + clean)[-12000:]
            if capturing_result:
                captured_result += clean
            else:
                probe = result_probe + clean
                marker = probe.find("WHEEL_FIXTURE_RESULT=")
                if marker >= 0:
                    capturing_result = True
                    captured_result = probe[marker:]
                else:
                    result_probe = probe[-32:]

ready_text = "TUI_READY_" + str(records) + "_" + str(block_rows)
is_full_app = mode.startswith("full-app-")
if is_full_app:
    ready_text = "Ask Pace or type /"
deadline = time.monotonic() + 120
while time.monotonic() < deadline and ready_text not in visible():
    read_for(0.1)
if ready_text not in visible():
    proc.terminate(); proc.wait(timeout=3)
    raise SystemExit("The real Ink PTY fixture did not finish its initial render within 120 seconds")

if idle_seconds > 0:
    read_for(idle_seconds)

started = time.monotonic()
latency = {"initial": [], "resized": []}
resized = False
resize_rows, resize_cols = (max(12, rows - 6), max(60, cols - 12)) if resize_enabled == "true" else (rows, cols)
for sample in range(sample_count):
    if proc.poll() is not None: raise SystemExit("The PTY app exited before input sampling completed")
    if resize_enabled == "true" and not resized and sample >= sample_count // 2:
        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", resize_rows, resize_cols, 0, 0))
        os.kill(proc.pid, signal.SIGWINCH)
        resized = True
        read_for(0.15)
    os.write(master, b"\x1b[<64;1;1M")
    read_for(0.03)
    target = sample + 1
    began = time.monotonic()
    if is_full_app:
        # A fresh complete token cannot match a previous frame in the rolling PTY buffer.
        marker = "Q" + secrets.token_hex(8) + "Z"
        if marker in visible(): raise SystemExit("Input acknowledgement already present before typing")
        os.write(master, marker.encode("ascii"))
        target_text = marker
    else:
        os.write(master, b"p")
        target_text = "TUI_INPUT_ACK_" + str(target)
    deadline = began + 8
    while time.monotonic() < deadline and target_text not in visible():
        read_for(0.02)
    if target_text not in visible() or proc.poll() is not None:
        proc.terminate(); proc.wait(timeout=3)
        raise SystemExit("The PTY app exited or input acknowledgement was not rendered within 8 seconds")
    latency["resized" if resized else "initial"].append((time.monotonic() - began) * 1000)
    if is_full_app:
        os.write(master, b"\x17")  # Ctrl+W removes the whole alphanumeric token.
        read_for(0.02)
    scheduled = started + duration * (sample + 1) / sample_count
    read_for(max(0, scheduled - time.monotonic()))

remaining = started + duration - time.monotonic()
if remaining > 0: read_for(remaining)
if is_full_app:
    os.write(master, b"\x03")
    read_for(0.05)
os.write(master, b"\x03")
deadline = time.monotonic() + 8
while proc.poll() is None and time.monotonic() < deadline: read_for(0.05)
if proc.poll() is None:
    proc.terminate()
    try: proc.wait(timeout=3)
    except subprocess.TimeoutExpired: proc.kill(); proc.wait()
result = re.search(r"WHEEL_FIXTURE_RESULT=(\{[^\n]+\})", captured_result)
math = __import__('math')
summary = {name: {"samples": len(values),
                  "p50Ms": round(sorted(values)[(len(values)-1)//2], 3) if values else 0,
                  "p95Ms": round(sorted(values)[max(0, math.ceil(len(values)*0.95)-1)], 3) if values else 0,
                  "p99Ms": round(sorted(values)[max(0, math.ceil(len(values)*0.99)-1)], 3) if values else 0,
                  "maxMs": round(max(values), 3) if values else 0} for name, values in latency.items()}
print(json.dumps({"exitCode": proc.returncode, "runtime": {"node": node_version, "platform": platform, "arch": arch},
                  "latency": summary, "inputLatencySamplesMs": latency, "fixtureResult": json.loads(result.group(1)) if result else None,
                  "geometry": {"initial": [rows, cols], "resized": [resize_rows, resize_cols]},
                  "workload": {"historyPairs": 0 if mode == "picker" else records,
                               "individualBlockRows": 0 if mode == "picker" or is_full_app else block_rows,
                               "streamMs": None if mode == "picker" or (is_full_app and idle_seconds > 0) else stream_ms,
                               "savedConversations": conversations, "durationSeconds": duration,
                               "idleSeconds": idle_seconds, "maxFps": max_fps,
                               "inputSamples": sample_count, "mode": mode, "shape": shape}}, indent=2))
os.close(master)
`;

try {
  const result = spawnSync("python3", [
    "-c", python,
    process.execPath,
    fixture,
    home,
    String(rows),
    String(cols),
    String(records),
    String(blockRows),
    String(durationSeconds),
    String(samples),
    String(streamMs),
    mode,
    shape,
    String(conversations),
    String(maxFps),
    String(idleSeconds),
    process.version,
    process.platform,
    process.arch,
    String(resize),
  ], { encoding: "utf8", timeout: (durationSeconds + 180) * 1_000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || `perf-tui exited ${result.status}`);
  const report: Record<string, unknown> = JSON.parse(result.stdout);
  if (rawReport) await writeFile(resolve(rawReport), JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  const fixtureSummary = report.fixtureResult as Record<string, unknown> | null;
  const diagnostics = fixtureSummary?.diagnostics;
  if (fixtureSummary && Array.isArray(diagnostics) && diagnostics.length > 120) {
    const rows = diagnostics as Array<Record<string, number>>;
    const range = (key: string) => {
      const values = rows.map(row => row[key]).filter(Number.isFinite);
      return values.length ? { min: Math.min(...values), max: Math.max(...values) } : undefined;
    };
    fixtureSummary.diagnostics = {
      intervals: rows.length,
      first: rows[0],
      last: rows.at(-1),
      rssBytes: range("rssBytes"),
      heapUsedBytes: range("heapUsedBytes"),
      eventLoopP95Ms: range("eventLoopP95Ms"),
      eventLoopMaxMs: range("eventLoopMaxMs"),
      gcTotals: fixtureSummary.gcTotals,
    };
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} finally {
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
}
