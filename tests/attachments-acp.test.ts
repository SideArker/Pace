import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  imageDimensions,
  imageDisplayLabel,
  imageExtensionFromBytes,
  parseLegacyImageMarkers,
  stripImagePathsForDisplay,
  stripImageTokensForPrompt,
  validImageAttachment,
  type ImageAttachment,
} from "../src/shared/attachments.js";
import {
  allocateGraphicsImageId,
  cleanupTerminalGraphics,
  detectTerminalGraphics,
  encodeIterm2Image,
  encodeKittyDelete,
  encodeKittyImage,
  selectImageRenderProtocol,
  wrapPositionedGraphic,
} from "../src/integrations/terminal-graphics.js";
import { AcpRunner } from "../src/integrations/acp-runner.js";
import { AgentRuntime } from "../src/integrations/agent-runtime.js";
import { operation, validOperation } from "../src/core/operations.js";
import { PromptQueue } from "../src/core/prompt-queue.js";
import { parseSession } from "../src/core/session-record.js";
import { newSession } from "../src/core/sessions.js";
import { linesFromSession } from "../src/components/session-transcript.js";
import { agentHandoff } from "../src/core/agent-context.js";

const fixture = fileURLToPath(new URL("./fixtures/acp-agent.mjs", import.meta.url));
const route = { agent: "codex" as const, backend: "acp" as const, model: "same-model" };
const runner = (scenario: string) =>
  new AcpRunner("codex", () => spawn(process.execPath, [fixture, scenario], { stdio: ["pipe", "pipe", "pipe"] }), 1000);

function minimalPng(width = 32, height = 16): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

describe("shared attachment model", () => {
  it("parses PNG, GIF, JPEG, and WebP dimensions and validates attachment records", () => {
    const png = minimalPng(640, 480);
    expect(imageExtensionFromBytes(png)).toBe("png");
    expect(imageDimensions(png)).toEqual({ width: 640, height: 480 });

    const gif = Buffer.alloc(10);
    gif.write("GIF89a", 0, "ascii");
    gif.writeUInt16LE(120, 6);
    gif.writeUInt16LE(80, 8);
    expect(imageDimensions(gif)).toEqual({ width: 120, height: 80 });

    const jpg = Buffer.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08,
      0x01, 0x00, 0x02, 0x00, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
    ]);
    expect(imageDimensions(jpg)).toEqual({ width: 512, height: 256 });

    const webp = Buffer.alloc(30);
    webp.write("RIFF", 0, "ascii");
    webp.write("WEBP", 8, "ascii");
    webp.write("VP8X", 12, "ascii");
    webp[24] = 99; // width 100
    webp[27] = 49; // height 50
    expect(imageDimensions(webp)).toEqual({ width: 100, height: 50 });

    const att: ImageAttachment = {
      id: "11111111-1111-4111-8111-111111111111",
      kind: "image",
      number: 1,
      path: "/secret/store/a.png",
      mimeType: "image/png",
      width: 640,
      height: 480,
      sizeBytes: 24,
    };
    expect(validImageAttachment(att)).toBe(true);
    expect(validImageAttachment({ ...att, number: 0 })).toBe(false);
    expect(imageDisplayLabel(att)).toBe("[Image #1 · 640×480]");
    expect(imageDisplayLabel({ ...att, missing: true })).toBe("[Image #1 · missing]");
  });

  it("converts legacy markers to compact numbered tokens without exposing filesystem paths", () => {
    const legacy = "Compare [Pace image: /home/u/.pace/a.png], [Pace image: /home/u/.pace/b.jpg], and [Pace image: /home/u/.pace/a.png]";
    const parsed = parseLegacyImageMarkers(legacy);
    expect(parsed.displayText).toBe("Compare [Image #1], [Image #2], and [Image #1]");
    expect(parsed.attachments).toHaveLength(2);
    expect(parsed.attachments[0]?.number).toBe(1);
    expect(parsed.attachments[1]?.number).toBe(2);
    expect(parsed.displayText).not.toContain("/home/u/.pace");
    expect(stripImagePathsForDisplay("Leak /home/u/.pace/a.png", parsed.attachments)).toBe("Leak [Image #1]");
  });
});

describe("terminal graphics capability detection and cleanup", () => {
  it("falls back to none for tmux, screen, dumb, non-TTY, and text mode", () => {
    expect(detectTerminalGraphics({ env: { KITTY_WINDOW_ID: "1" }, isTTY: true, mode: "text" }).protocol).toBe("none");
    expect(detectTerminalGraphics({ env: { KITTY_WINDOW_ID: "1" }, isTTY: false }).protocol).toBe("none");
    expect(detectTerminalGraphics({ env: { KITTY_WINDOW_ID: "1", TMUX: "/tmp/tmux" }, isTTY: true }).protocol).toBe("none");
    expect(detectTerminalGraphics({ env: { KITTY_WINDOW_ID: "1", STY: "1234" }, isTTY: true }).protocol).toBe("none");
    expect(detectTerminalGraphics({ env: { TERM: "dumb" }, isTTY: true }).protocol).toBe("none");
    expect(detectTerminalGraphics({ env: { TERM: "xterm-256color" }, isTTY: true }).protocol).toBe("none");

    const kitty = detectTerminalGraphics({ env: { KITTY_WINDOW_ID: "1", TERM: "xterm-kitty" }, isTTY: true });
    expect(kitty.protocol).toBe("kitty");
    expect(selectImageRenderProtocol(kitty, "image/png", { KITTY_WINDOW_ID: "1" })).toBe("kitty");
    expect(selectImageRenderProtocol(kitty, "image/jpeg", { KITTY_WINDOW_ID: "1" })).toBe("none");
    expect(selectImageRenderProtocol(kitty, "image/jpeg", { TERM_PROGRAM: "WezTerm" })).toBe("iterm2");

    const iterm = detectTerminalGraphics({ env: { TERM_PROGRAM: "iTerm.app" }, isTTY: true });
    expect(iterm.protocol).toBe("iterm2");
  });

  it("chunks Kitty graphics, formats iTerm2 sequences, and emits cleanup deletes", () => {
    const bigPng = Buffer.concat([minimalPng(40, 20), Buffer.alloc(6000, 1)]);
    const id = allocateGraphicsImageId();
    const seq = encodeKittyImage(bigPng, { id, cols: 6, rows: 3 });
    expect(seq).toContain(`a=T,f=100,t=d,i=${id},c=6,r=3,q=2,m=1;`);
    expect(seq).toContain("m=0;");
    expect(encodeKittyDelete(id)).toBe(`\x1b_Ga=d,d=i,i=${id},q=2\x1b\\`);
    expect(wrapPositionedGraphic(seq, 5, 4)).toMatch(/^\x1b7\x1b\[5;4H.*\x1b8$/);
    expect(encodeIterm2Image(minimalPng(), { cols: 6, rows: 3 })).toContain("\x1b]1337;File=inline=1;");

    const deleted: string[] = [];
    cleanupTerminalGraphics(s => deleted.push(s));
    expect(deleted).toEqual(["\x1b_Ga=d,d=a,q=2\x1b\\"]);
    cleanupTerminalGraphics(s => deleted.push(s));
    expect(deleted).toHaveLength(1);
  });
});

describe("ACP attachment delivery, queue, and resume persistence", () => {
  it("reports image capability as unknown before initialize and delivers validated structured attachments", async () => {
    expect(new AcpRunner("codex").capabilities?.images).toEqual({ status: "unknown" });

    const dir = await mkdtemp(join(tmpdir(), "pace-att-acp-"));
    try {
      const pngPath = join(dir, "valid.png");
      const pngBytes = minimalPng(100, 50);
      await writeFile(pngPath, pngBytes);
      const att: ImageAttachment = {
        id: "22222222-2222-4222-8222-222222222222",
        kind: "image",
        number: 1,
        path: pngPath,
        mimeType: "image/png",
        sizeBytes: pngBytes.length,
        width: 100,
        height: 50,
      };

      const sentPrompts: unknown[] = [];
      const res = await runner("images").run("Describe [Image #1]", dir, route, undefined, event => {
        if (event.kind === "prompt") sentPrompts.push(event.input);
      }, undefined, "main", undefined, undefined, undefined, undefined, undefined, [att]);
      expect(res.result).toBe('Fresh ["text","image"]');
      expect(sentPrompts).toEqual([
        [
          { type: "text", text: "Describe" },
          { type: "image", data: pngBytes.toString("base64"), mimeType: "image/png" },
        ],
      ]);

      const imageOnlyPrompts: unknown[] = [];
      await runner("images").run("[Image #1]", dir, route, undefined, event => {
        if (event.kind === "prompt") imageOnlyPrompts.push(event.input);
      }, undefined, "main", undefined, undefined, undefined, undefined, undefined, [att]);
      expect(imageOnlyPrompts).toEqual([
        [{ type: "image", data: pngBytes.toString("base64"), mimeType: "image/png" }],
      ]);

      await expect(
        runner("no-images").run("Describe [Image #1]", dir, route, undefined, () => {}, undefined, "main", undefined, undefined, undefined, undefined, undefined, [att]),
      ).rejects.toThrow("does not support image input");

      const missingAtt = { ...att, path: join(dir, "gone.png") };
      await expect(
        runner("images").run("Describe [Image #1]", dir, route, undefined, () => {}, undefined, "main", undefined, undefined, undefined, undefined, undefined, [missingAtt]),
      ).rejects.toThrow("missing or unreadable");

      const badPath = join(dir, "corrupt.png");
      await writeFile(badPath, Buffer.from("plain text not an image"));
      await expect(
        runner("images").run("Describe [Image #1]", dir, route, undefined, () => {}, undefined, "main", undefined, undefined, undefined, undefined, undefined, [{ ...att, path: badPath }]),
      ).rejects.toThrow("unsupported or corrupt image format");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("persists image attachments across queue operations, session records, handoffs, and resume", () => {
    const session = newSession("/tmp/proj", "manual");
    const att: ImageAttachment = {
      id: "33333333-3333-4333-8333-333333333333",
      kind: "image",
      number: 1,
      path: "/tmp/proj/.pace/img-1.png",
      mimeType: "image/png",
      width: 800,
      height: 600,
    };
    const op = operation("Review [Image #1]", session.id, undefined, [att]);
    expect(validOperation(op)).toBe(true);

    const queue = new PromptQueue();
    queue.add(session.id, op);
    queue.editById(session.id, op.id, "Please review [Image #1]");
    expect(queue.operations(session.id)[0]?.attachments).toEqual([att]);

    session.queuedPrompts = [...queue.operations(session.id)];
    session.turns.push({
      prompt: "Check [Image #1]",
      attachments: [att],
      result: "Looks good",
      at: new Date().toISOString(),
      route,
    });
    const parsed = parseSession(JSON.parse(JSON.stringify(session)), "/tmp/proj");
    expect(parsed).toBeDefined();
    expect(parsed!.queuedPrompts?.[0]).toMatchObject({ attachments: [att] });
    expect(parsed!.turns[0]?.attachments).toEqual([att]);

    const rebuilt = linesFromSession(parsed!, 1, ref => ref);
    const userLine = rebuilt.lines.find(l => l.role === "you");
    expect(userLine?.text).toBe("Check [Image #1]");
    expect(userLine?.text).not.toContain("/tmp/proj/.pace");
    expect(userLine?.attachments).toEqual([att]);

    const handoff = agentHandoff(parsed!, "main");
    expect(handoff).toContain("[Image #1 (not transferred)]");
    expect(handoff).toContain('"user":"Check"');
    expect(handoff).not.toContain("/tmp/proj/.pace/img-1.png");
  });

  it("strips only attached visual [Image #N] tokens while keeping unrelated text and indentation", () => {
    expect(stripImageTokensForPrompt("[Image #1] \nhow the heck do i even open this lol", [{ number: 1 }]))
      .toBe("how the heck do i even open this lol");
    expect(stripImageTokensForPrompt("Look at [Image #1] and [Image #2] please", [{ number: 1 }, { number: 2 }]))
      .toBe("Look at and please");
    expect(stripImageTokensForPrompt("Compare [Image #1] and [Image #99]", [{ number: 1 }]))
      .toBe("Compare and [Image #99]");
    expect(stripImageTokensForPrompt("Line 1\n  keep indent\n[Image #1]\nLine 4", [{ number: 1 }]))
      .toBe("Line 1\n  keep indent\nLine 4");
    expect(stripImageTokensForPrompt("[Image #1]", [{ number: 1 }])).toBe("");
    expect(stripImageTokensForPrompt("Keep [Image #1]", [])).toBe("Keep [Image #1]");
  });

  it("forwards image attachments through AgentRuntime.run to AcpRunner", async () => {
    const att: ImageAttachment = {
      id: "44444444-4444-4444-4444-444444444444",
      kind: "image",
      number: 1,
      path: "/tmp/proj/.pace/img-runtime.png",
      mimeType: "image/png",
      width: 32,
      height: 16,
    };
    const spy = vi.spyOn(AcpRunner.prototype, "run").mockResolvedValue({ result: "ok", completed: true });
    try {
      const runtime = new AgentRuntime();
      const onProgress = () => {};
      const res = await runtime.run("Describe [Image #1]", "/tmp/proj", route, undefined, onProgress, undefined, "main", undefined, "request-approval", undefined, undefined, undefined, [att]);
      expect(res.result).toBe("ok");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[12]).toEqual([att]);
    } finally {
      spy.mockRestore();
    }
  });
});
