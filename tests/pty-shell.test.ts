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
  cwd?: string;
  rows?: number;
  cols?: number;
  resizeAfterMount?: { rows: number; cols: number };
  sendKey?: string;
  signalAfterMount?: "SIGTERM";
  waitText?: string;
}) {
  const script = `
import fcntl, os, pty, re, select, signal, struct, subprocess, sys, termios, time

home_dir = sys.argv[1]
cli_entry = sys.argv[2]
rows = int(sys.argv[3])
cols = int(sys.argv[4])
resize_rows = int(sys.argv[5])
resize_cols = int(sys.argv[6])
send_key = sys.argv[7]
send_signal = sys.argv[8]
cwd = sys.argv[9] or os.getcwd()
wait_text = sys.argv[10]
cli_args = sys.argv[11:]

ansi_re = re.compile(r"\\x1b\\[[0-9;?]*[ -/]*[@-~]")
def plain(s):
    return ansi_re.sub("", s)

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

env = os.environ.copy()
env["HOME"] = home_dir
env["TERM"] = "xterm-256color"
for k in ("CI", "GITHUB_ACTIONS", "CONTINUOUS_INTEGRATION"):
    env.pop(k, None)

proc = subprocess.Popen(
    ["node", cli_entry, *cli_args],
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
        ready_text = wait_text if wait_text else ""
        if not mounted and ("Ask Pace" in joined or "pace" in joined) and (not ready_text or ready_text in plain(joined)):
            mounted = True
            if resize_rows > 0 and resize_cols > 0 and not resized:
                fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", resize_rows, resize_cols, 0, 0))
                os.kill(proc.pid, signal.SIGWINCH)
                resized = True
                time.sleep(0.25)
    elif proc.poll() is not None:
        break

    if mounted and not sent_exit:
        sent_exit = True
        time.sleep(0.2)
        if send_signal == "SIGTERM":
            os.kill(proc.pid, signal.SIGTERM)
        else:
            os.write(master, send_key.encode("utf-8"))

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
      cliEntry,
      String(options.rows ?? 28),
      String(options.cols ?? 110),
      String(options.resizeAfterMount?.rows ?? 0),
      String(options.resizeAfterMount?.cols ?? 0),
      options.sendKey ?? "\x03",
      options.signalAfterMount ?? "",
      options.cwd ?? "",
      options.waitText ?? "",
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

describe.skipIf(!canRunLinuxPty)("real Linux PTY shell smoke", { timeout: 15_000 }, () => {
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
});
