import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { PaceStore, newSession } from "../src/core/sessions.js";
import { DEFAULT_CONFIG } from "../src/shared/config.js";

const cliEntry = resolve(process.cwd(), "dist/entrypoints/cli.js");
const pythonCheck = process.platform === "linux" ? spawnSync("python3", ["-c", "import pty, fcntl, termios"], { encoding: "utf8" }) : { status: 1 };
const canRunLinuxPty = process.platform === "linux" && pythonCheck.status === 0 && existsSync(cliEntry);

const createdDirs: string[] = [];

afterEach(async () => {
  for (const dir of createdDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  }
});

function runCliInPty(options: {
  homeDir: string;
  args: string[];
  commandPrefix?: string[];
  entry?: string;
  cwd?: string;
  rows?: number;
  cols?: number;
  resizeAfterMount?: { rows: number; cols: number };
  sendKey?: string;
  sendKeys?: string[];
  sendKeysAfterWait?: string[];
  finalKey?: string;
  waitAfterKeys?: string;
  signalAfterMount?: "SIGTERM";
  waitText?: string;
}) {
  const script = `
import fcntl, json, os, pty, re, select, signal, struct, subprocess, sys, termios, time

home_dir = sys.argv[1]
command_prefix = json.loads(sys.argv[2])
entry = sys.argv[3]
rows = int(sys.argv[4])
cols = int(sys.argv[5])
resize_rows = int(sys.argv[6])
resize_cols = int(sys.argv[7])
send_keys = json.loads(sys.argv[8])
send_keys_after_wait = json.loads(sys.argv[9])
final_key = sys.argv[10]
send_signal = sys.argv[11]
cwd = sys.argv[12] or os.getcwd()
wait_text = sys.argv[13]
wait_after_keys = sys.argv[14]
cli_args = sys.argv[15:]

ansi_re = re.compile(r"\\x1b\\[[0-9;?]*[ -/]*[@-~]")
def plain(s):
    return ansi_re.sub("", s)

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

env = os.environ.copy()
env["HOME"] = home_dir
env["PACE_HOME"] = os.path.join(home_dir, ".pace")
env["TERM"] = "xterm-256color"
for k in list(env):
    if any(secret in k.upper() for secret in ("TOKEN", "SECRET", "PASSWORD", "API_KEY", "ACCESS_KEY", "CREDENTIAL")):
        env.pop(k, None)
for k in ("CI", "GITHUB_ACTIONS", "CONTINUOUS_INTEGRATION"):
    env.pop(k, None)

proc = subprocess.Popen(
    [*command_prefix, *([entry] if entry else []), *cli_args],
    cwd=cwd,
    stdin=slave,
    stdout=slave,
    stderr=slave,
    env=env,
    close_fds=True,
    start_new_session=True,
)
os.close(slave)

chunks = []
deadline = time.monotonic() + 12.0
mounted = False
resized = False
sent_exit = False
next_key = 0
next_key_after_wait = 0
last_key_at = 0.0

while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if master in r:
        try:
            data = os.read(master, 65536)
        except OSError:
            break
        if not data:
            break
        text = data.decode("utf-8", "replace")
        chunks.append(text)
        joined = "".join(chunks)
        visible = plain(joined)
        ready_text = wait_text if wait_text else ""
        if not mounted and ("Ask Pace" in visible or "pace" in visible or "\x1b[?1049h" in joined) and (not ready_text or ready_text in visible):
            mounted = True
            if resize_rows > 0 and resize_cols > 0 and not resized:
                fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", resize_rows, resize_cols, 0, 0))
                os.kill(proc.pid, signal.SIGWINCH)
                resized = True
                time.sleep(0.25)
    elif proc.poll() is not None:
        break

    if mounted and not sent_exit:
        if next_key < len(send_keys):
            time.sleep(0.15)
            os.write(master, send_keys[next_key].encode("utf-8"))
            next_key += 1
            last_key_at = time.monotonic()
        elif (not wait_after_keys or wait_after_keys in visible) and (not next_key or time.monotonic() - last_key_at >= 0.7):
            if next_key_after_wait < len(send_keys_after_wait):
                os.write(master, send_keys_after_wait[next_key_after_wait].encode("utf-8"))
                next_key_after_wait += 1
                last_key_at = time.monotonic()
            elif not next_key_after_wait or time.monotonic() - last_key_at >= 0.7:
                sent_exit = True
                time.sleep(0.2)
                if send_signal == "SIGTERM":
                    os.kill(proc.pid, signal.SIGTERM)
                elif final_key:
                    os.write(master, final_key.encode("utf-8"))

    if proc.poll() is not None:
        # Drain remaining output after exit
        while True:
            r2, _, _ = select.select([master], [], [], 0.05)
            if master not in r2:
                break
            try:
                more = os.read(master, 65536)
                if not more:
                    break
                chunks.append(more.decode("utf-8", "replace"))
            except OSError:
                break
        break

if proc.poll() is None:
    proc.terminate()
    try:
        proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()

os.close(master)
sys.stdout.write("EXIT_CODE=" + str(proc.returncode) + "\\n")
sys.stdout.write("".join(chunks))
`;

  const result = spawnSync(
    "python3",
    [
      "-c",
      script,
      options.homeDir,
      JSON.stringify(options.commandPrefix ?? ["node"]),
      options.entry ?? cliEntry,
      String(options.rows ?? 28),
      String(options.cols ?? 110),
      String(options.resizeAfterMount?.rows ?? 0),
      String(options.resizeAfterMount?.cols ?? 0),
      JSON.stringify(options.sendKeys ?? []),
      JSON.stringify(options.sendKeysAfterWait ?? []),
      options.finalKey ?? options.sendKey ?? "\x03",
      options.signalAfterMount ?? "",
      options.cwd ?? "",
      options.waitText ?? "",
      options.waitAfterKeys ?? "",
      ...options.args,
    ],
    { encoding: "utf8", timeout: 20_000 },
  );
  if (result.error) throw result.error;
  const output = result.stdout ?? "";
  const firstNewline = output.indexOf("\n");
  const header = firstNewline >= 0 ? output.slice(0, firstNewline) : output;
  const exitCode = Number(header.replace("EXIT_CODE=", "").trim());
  const rawPty = firstNewline >= 0 ? output.slice(firstNewline + 1) : "";
  return { exitCode, rawPty, plainText: stripVTControlCharacters(rawPty) };
}

describe.skipIf(!canRunLinuxPty)("real Linux PTY shell smoke", { timeout: 45_000 }, () => {
  it("enters and cleanly exits alternate screen on --alt-screen + resize + Ctrl+C without clearing host scrollback", async () => {
    const home = await mkdtemp(join(tmpdir(), "pace-pty-alt-"));
    createdDirs.push(home);
    const paceDir = new PaceStore(join(home, ".pace")).dataDir;
    await mkdir(paceDir, { recursive: true });
    await writeFile(join(paceDir, "config.json"), JSON.stringify({ ...DEFAULT_CONFIG, skillFolder: null }), "utf8");

    const run = runCliInPty({
      homeDir: home,
      args: ["--alt-screen"],
      rows: 28,
      cols: 112,
      resizeAfterMount: { rows: 22, cols: 84 },
      sendKey: "\x03", // Ctrl+C cleanly exits idle session
    });

    expect(run.exitCode).toBe(0);
    expect(run.rawPty).toContain("\x1b[?1049h");
    expect(run.rawPty).toContain("\x1b[?1049l");
    expect(run.rawPty).toContain("\x1b[?25h");
    const outsideAlt = run.rawPty.replace(/\x1b\[\?1049h[\s\S]*\x1b\[\?1049l/, "");
    expect(outsideAlt).not.toContain("\x1b[3J");
    expect(run.plainText).toContain("pace");
  });

  it("emits no clear-scrollback escapes at steady fullscreen size (--alt-screen) before Ctrl+C exit", async () => {
    const home = await mkdtemp(join(tmpdir(), "pace-pty-steady-"));
    createdDirs.push(home);
    const paceDir = new PaceStore(join(home, ".pace")).dataDir;
    await mkdir(paceDir, { recursive: true });
    await writeFile(join(paceDir, "config.json"), JSON.stringify({ ...DEFAULT_CONFIG, skillFolder: null }), "utf8");

    const run = runCliInPty({
      homeDir: home,
      args: ["--alt-screen"],
      rows: 28,
      cols: 112,
      sendKey: "\x03",
    });

    expect(run.exitCode).toBe(0);
    expect(run.rawPty).toContain("\x1b[?1049h");
    expect(run.rawPty).toContain("\x1b[?1049l");
    expect(run.rawPty).not.toContain("\x1b[3J");
  });

  it("runs in inline scrollback mode with --no-alt-screen without entering alternate screen", async () => {
    const home = await mkdtemp(join(tmpdir(), "pace-pty-inline-"));
    createdDirs.push(home);
    const paceDir = new PaceStore(join(home, ".pace")).dataDir;
    await mkdir(paceDir, { recursive: true });
    await writeFile(join(paceDir, "config.json"), JSON.stringify({ ...DEFAULT_CONFIG, skillFolder: null }), "utf8");

    const run = runCliInPty({
      homeDir: home,
      args: ["--no-alt-screen"],
      rows: 28,
      cols: 100,
      sendKey: "\x03",
      waitText: "Ask Pace or type /",
    });

    expect(run.exitCode).toBe(0);
    expect(run.rawPty).not.toContain("\x1b[?1049h");
    expect(run.plainText).toContain("Ask Pace or type /");
  });

  it("restores alternate screen and cursor on SIGTERM termination", async () => {
    const home = await mkdtemp(join(tmpdir(), "pace-pty-sigterm-"));
    createdDirs.push(home);
    const paceDir = new PaceStore(join(home, ".pace")).dataDir;
    await mkdir(paceDir, { recursive: true });
    await writeFile(join(paceDir, "config.json"), JSON.stringify({ ...DEFAULT_CONFIG, skillFolder: null }), "utf8");

    const run = runCliInPty({
      homeDir: home,
      args: ["--alt-screen"],
      rows: 26,
      cols: 112,
      signalAfterMount: "SIGTERM",
    });

    expect(run.rawPty).toContain("\x1b[?1049h");
    expect(run.rawPty.lastIndexOf("\x1b[?1049l")).toBeGreaterThan(run.rawPty.indexOf("\x1b[?1049h"));
    expect(run.rawPty.lastIndexOf("\x1b[?25h")).toBeGreaterThan(run.rawPty.indexOf("\x1b[?1049h"));
    const outsideAlt = run.rawPty.replace(/\x1b\[\?1049h[\s\S]*\x1b\[\?1049l/, "");
    expect(outsideAlt).not.toContain("\x1b[3J");
  });

  it("preserves saved conversations across fullscreen PTY restart without corrupting store", async () => {
    const home = await mkdtemp(join(tmpdir(), "pace-pty-restart-"));
    createdDirs.push(home);
    const project = join(home, "project");
    await mkdir(project, { recursive: true });
    const store = new PaceStore(join(home, ".pace"));
    await mkdir(store.dataDir, { recursive: true });
    await writeFile(join(store.dataDir, "config.json"), JSON.stringify({ ...DEFAULT_CONFIG, skillFolder: null }), "utf8");
    const saved = newSession(project, "manual");
    saved.title = "PTY Saved";
    saved.turns = [{ prompt: "Saved prompt", result: "Saved reply", at: new Date().toISOString() }];
    await store.saveChanges(saved, true);

    const run1 = runCliInPty({ homeDir: home, cwd: project, args: ["--alt-screen"], rows: 28, cols: 120, sendKey: "\x03", waitText: "PTY Saved" });
    expect(run1.exitCode).toBe(0);
    expect(run1.plainText).toContain("PTY Saved");

    const run2 = runCliInPty({ homeDir: home, cwd: project, args: ["--alt-screen"], rows: 28, cols: 120, sendKey: "\x03", waitText: "PTY Saved" });
    expect(run2.exitCode).toBe(0);
    expect(run2.plainText).toContain("PTY Saved");
    const reloaded = (await new PaceStore(join(home, ".pace")).load(project, saved.id))!;
    expect(reloaded.turns).toHaveLength(1);
    expect(reloaded.turns[0]!.result).toBe("Saved reply");
  });

  it("scrolls an oversized transcript in a real PTY during streaming, keeps the composer fixed, and resumes at End", async () => {
    const home = await mkdtemp(join(tmpdir(), "pace-pty-wheel-fixture-"));
    createdDirs.push(home);
    const fixture = resolve(process.cwd(), "tests/fixtures/transcript-viewport-pty.tsx");
    const run = runCliInPty({
      homeDir: home,
      args: [],
      commandPrefix: ["node", "--import", "tsx"],
      entry: fixture,
      rows: 22,
      cols: 90,
      waitText: "",
      waitAfterKeys: "fixture-stream-update-000002",
      sendKeysAfterWait: [
        ...Array.from({ length: 28 }, () => "\u001b[<64;1;1M"),
        "\u001b[F",
      ],
    });

    expect(run.exitCode).toBe(0);
    expect(run.rawPty).toContain("\u001b[?1000h\u001b[?1002h\u001b[?1006h");
    expect(run.rawPty).toContain("\u001b[?1006l\u001b[?1002l\u001b[?1000l");
    expect(run.plainText).toContain("fixture-history-00");
    expect(run.plainText).toContain("fixture-oversized-47");
    expect(run.plainText).toContain("FIXED_COMPOSER");
    expect(run.plainText).toContain("FIXED_DOCK");
    const resultText = run.plainText.match(/WHEEL_FIXTURE_RESULT=(\{[^\n]+\})/)?.[1];
    expect(resultText).toBeDefined();
    expect(JSON.parse(resultText!)).toMatchObject({ autoFollow: true, detachedWhileStreaming: true, resumed: true });
    expect(JSON.parse(resultText!).streamed).toBeGreaterThan(2);
  });

  it("sizes the full command registry from actual PTY height", async () => {
    const home = await mkdtemp(join(tmpdir(), "pace-pty-menu-"));
    createdDirs.push(home);
    const paceDir = new PaceStore(join(home, ".pace")).dataDir;
    await mkdir(paceDir, { recursive: true });
    await writeFile(join(paceDir, "config.json"), JSON.stringify({ ...DEFAULT_CONFIG, skillFolder: null }), "utf8");
    const runAtHeight = (rows: number) => runCliInPty({
      homeDir: home,
      args: ["--alt-screen"],
      rows,
      cols: 110,
      sendKeys: ["/"],
      signalAfterMount: "SIGTERM",
      waitText: "Vex unavailable; manual turns work",
      waitAfterKeys: " of ",
    });
    const small = runAtHeight(20);
    const large = runAtHeight(42);
    const visibleCount = (value: string) => [...value.matchAll(/1\s*[–-]\s*(\d+)\s+of\s+(\d+)/g)].map(match => Number(match[1])).at(-1);

    expect(small.exitCode).toBe(-15);
    expect(large.exitCode).toBe(-15);
    expect(visibleCount(small.plainText)).toBeDefined();
    expect(visibleCount(large.plainText)).toBeDefined();
    expect(visibleCount(large.plainText)!).toBeGreaterThan(visibleCount(small.plainText)!);
  });

  it("renders all real Smart Usage windows that fit a large right dock in a real PTY", async () => {
    const home = await mkdtemp(join(tmpdir(), "pace-pty-usage-"));
    createdDirs.push(home);
    const fixture = resolve(process.cwd(), "tests/fixtures/usage-bar-pty.tsx");
    const run = runCliInPty({
      homeDir: home,
      args: [],
      commandPrefix: ["node", "--import", "tsx"],
      entry: fixture,
      rows: 42,
      cols: 120,
      waitText: "USAGE_FIXTURE_RESULT=",
    });

    expect(run.exitCode).toBe(0);
    expect(run.plainText).toContain("RIGHT_DOCK_USAGE");
    expect(run.plainText).toContain("FIXED_COMPOSER");
    for (const label of ["[5m]", "[1h]", "[2h]", "[5h]", "[8h]", "[12h]", "[1d]", "[7d]", "[30d]"]) {
      expect(run.plainText).toContain(label);
    }
    const resultText = run.plainText.match(/USAGE_FIXTURE_RESULT=(\{[^\n]+\})/)?.[1];
    expect(resultText).toBeDefined();
    expect(JSON.parse(resultText!)).toEqual({ selected: 9, height: 36 });
  });
});
