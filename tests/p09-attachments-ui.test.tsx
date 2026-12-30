import React from "react";
import { PassThrough, Writable } from "node:stream";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deleteDraftRange,
  displayPastedBlocks,
  insertImageToken,
  removeImageBlockByAttachmentId,
  skipPastedBlock,
  syncImageBlocksFromText,
} from "../src/components/composer-editing.js";
import { Composer } from "../src/components/Composer.js";
import { QueuedMessages } from "../src/components/QueuedMessages.js";
import { applySettingsPatch } from "../src/components/SettingsManager.js";
import { AttachmentStrip, computeAttachmentStripRows, ImagePreviewModal, TerminalImageGraphic } from "../src/ui/features/ImagePreview.js";
import { FocusProvider } from "../src/ui/input/index.js";
import { DEFAULT_CONFIG, parseConfig } from "../src/shared/config.js";
import type { ImageAttachment } from "../src/shared/attachments.js";

class Output extends Writable {
  isTTY = true;
  columns = 90;
  rows = 24;
  writes: string[] = [];
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
    this.writes.push(chunk.toString());
    done();
  }
}

const instances: Array<ReturnType<typeof render>> = [];
const originalTerm = process.env.TERM;
afterEach(() => {
  for (const instance of instances.splice(0)) instance.unmount();
  vi.restoreAllMocks();
  delete process.env.KITTY_WINDOW_ID;
  delete process.env.TMUX;
  if (originalTerm === undefined) delete process.env.TERM;
  else process.env.TERM = originalTerm;
});

function mountInteractive(element: React.ReactElement, columns = 90, rows = 24) {
  const stdout = Object.assign(new Output(), { columns, rows });
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => {},
    ref: () => {},
    unref: () => {},
  });
  const instance = render(element, {
    stdin,
    stdout,
    stderr: new PassThrough(),
    interactive: true,
    exitOnCtrlC: false,
    patchConsole: false,
    alternateScreen: false,
    maxFps: 1000,
  });
  instances.push(instance);
  return {
    stdout,
    stdin,
    instance,
    raw: () => stdout.writes.join(""),
    frame: () => stripVTControlCharacters(stdout.writes.join("")),
    async send(seq: string) {
      stdout.writes.length = 0;
      stdin.write(seq);
      await new Promise(resolve => setImmediate(resolve));
      await instance.waitUntilRenderFlush();
    },
  };
}

function minimalPng(): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(16, 16);
  buf.writeUInt32BE(16, 20);
  return buf;
}

describe("atomic [Image #N] tokens in composer-editing", () => {
  it("inserts, skips cursor past, displays cleanly, and deletes image tokens atomically", () => {
    const first = insertImageToken("Look at", 7, "[Image #1]", "img-1", []);
    expect(first.value).toBe("Look at [Image #1] ");
    expect(first.blocks).toHaveLength(1);
    expect(first.blocks[0]).toMatchObject({ kind: "image", label: "[Image #1]", attachmentId: "img-1" });

    // Cursor cannot stop inside [Image #1]
    expect(skipPastedBlock(first.blocks[0]!.start + 3, "left", first.blocks)).toBe(first.blocks[0]!.start);
    expect(skipPastedBlock(first.blocks[0]!.start + 3, "right", first.blocks)).toBe(first.blocks[0]!.end);

    // Display preserves exact [Image #1] label
    const display = displayPastedBlocks(first.value, first.cursor, first.blocks);
    expect(display.value).toBe("Look at [Image #1] ");

    // Backspace touching any character inside [Image #1] deletes the whole token atomically
    const deleted = deleteDraftRange(first.value, first.blocks[0]!.end - 1, first.blocks[0]!.end, first.blocks);
    expect(deleted.value).toBe("Look at  ");
    expect(deleted.blocks).toHaveLength(0);

    // Remove by attachment ID trims cleanly
    const removed = removeImageBlockByAttachmentId(first.value, first.cursor, "img-1", first.blocks);
    expect(removed.removed).toBe(true);
    expect(removed.value).toBe("Look at ");

    // Resyncing blocks from text recovers image tokens after external value reset
    const resynced = syncImageBlocksFromText("Check [Image #2] now", [{ id: "img-2", number: 2 }], []);
    expect(resynced).toHaveLength(1);
    expect(resynced[0]?.label).toBe("[Image #2]");
  });
});

describe("Composer image paste + AttachmentStrip + ImagePreviewModal keyboard flow", () => {
  it("keeps pasted images out of the text input, preserves text paste, submits image-only drafts, and clears on Ctrl+C", async () => {
    const att: ImageAttachment = {
      id: "att-1",
      kind: "image",
      number: 1,
      path: "/private/store/secret-uuid.png",
      mimeType: "image/png",
      width: 640,
      height: 480,
    };
    const removedIds: string[] = [];
    const submitted: string[] = [];
    let nextPaste: ImageAttachment | string = att;

    function Harness() {
      const [value, setValue] = React.useState("");
      const [attachments, setAttachments] = React.useState<ImageAttachment[]>([]);
      return (
        <FocusProvider initialRegion="composer">
          <Composer
            value={value}
            onChange={setValue}
            onSubmit={text => submitted.push(text)}
            attachments={attachments}
            onAttachmentsRemoved={ids => {
              removedIds.push(...ids);
              setAttachments(prev => prev.filter(a => !ids.includes(a.id)));
            }}
            onImagePaste={async () => {
              if (typeof nextPaste !== "string") setAttachments(prev => [...prev, nextPaste as ImageAttachment]);
              return nextPaste;
            }}
            history={[]}
            disabled={false}
            shellMode={false}
            placeholder="Ask"
            onComplete={() => {}}
            width={80}
          />
        </FocusProvider>
      );
    }

    const ui = mountInteractive(<Harness />, 80, 12);
    // Ctrl+V pastes image -> attachment is kept in strip, NOT inserted into text input
    await ui.send("\x16");
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(ui.frame()).not.toContain("[Image #1]");
    expect(ui.frame()).not.toContain("/private/store");

    // Image-only draft submits with empty text
    await ui.send("\r");
    await vi.waitFor(() => expect(submitted).toEqual([""]));

    // Ctrl+V with text still works identically and Backspace on text keeps the image attachment
    nextPaste = "pasted text";
    await ui.send("\x16");
    await vi.waitFor(() => expect(ui.frame()).toContain("pasted text"));
    await ui.send("\x7f");
    expect(removedIds).toEqual([]);

    // Clear with Ctrl+C removes image attachment too
    await ui.send("\x03");
    await vi.waitFor(() => expect(removedIds).toContain("att-1"));
  });

  it("navigates AttachmentStrip with keyboard, opens ImagePreviewModal, removes attachment, and falls back to text chips", async () => {
    const atts: ImageAttachment[] = [
      { id: "a1", kind: "image", number: 1, path: "/tmp/nonexistent-1.png", mimeType: "image/png", width: 800, height: 600 },
      { id: "a2", kind: "image", number: 2, path: "/tmp/nonexistent-2.jpg", mimeType: "image/jpeg", width: 320, height: 240 },
    ];
    const onPreview = vi.fn();
    const onRemove = vi.fn();
    const onBlur = vi.fn();

    function StripHarness() {
      const [idx, setIdx] = React.useState(0);
      return (
        <FocusProvider initialRegion="composer">
          <AttachmentStrip
            attachments={atts}
            width={80}
            terminalHeight={24}
            isFullscreen={false}
            previewMode="text"
            focused
            selectedIndex={idx}
            onSelectIndex={setIdx}
            onPreview={onPreview}
            onRemove={onRemove}
            onBlur={onBlur}
          />
        </FocusProvider>
      );
    }

    const ui = mountInteractive(<StripHarness />, 80, 12);
    expect(ui.frame()).toContain("[Image #1 · 800×600]");
    expect(ui.frame()).toContain("[Image #2 · 320×240]");
    expect(ui.raw()).not.toContain("\x1b_G"); // text fallback emits zero Kitty escapes

    await ui.send("\x1b[C"); // right arrow -> Image #2
    await ui.send("\r"); // Enter -> preview Image #2
    expect(onPreview).toHaveBeenCalledWith(atts[1]);

    await ui.send("d"); // d -> remove Image #2
    expect(onRemove).toHaveBeenCalledWith(atts[1]);

    await ui.send("\x1b"); // Esc -> blur back to composer
    await vi.waitFor(() => expect(onBlur).toHaveBeenCalledTimes(1));

    // Preview modal renders fallback text cleanly and removes on d
    const modalRemove = vi.fn();
    const modal = mountInteractive(
      <FocusProvider initialRegion="modal">
        <ImagePreviewModal
          attachment={atts[0]!}
          width={80}
          height={22}
          previewMode="text"
          onClose={() => {}}
          onRemove={modalRemove}
        />
      </FocusProvider>,
      80,
      22,
    );
    expect(modal.frame()).toContain("Image #1");
    expect(modal.frame()).toContain("800×600");
    await modal.send("d");
    expect(modalRemove).toHaveBeenCalledTimes(1);
  });

  it("emits Kitty graphics for PNG in verified fullscreen terminal and deletes placement on unmount", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pace-p09-gfx-"));
    try {
      const pngPath = join(dir, "thumb.png");
      await writeFile(pngPath, minimalPng());
      process.env.KITTY_WINDOW_ID = "1";
      process.env.TERM = "xterm-kitty";
      const att: ImageAttachment = { id: "g1", kind: "image", number: 1, path: pngPath, mimeType: "image/png", width: 16, height: 16 };

      expect(computeAttachmentStripRows({ count: 1, terminalHeight: 24, isFullscreen: true, isTTY: true, env: { KITTY_WINDOW_ID: "1", TERM: "xterm-kitty" }, hasGraphicsPosition: true })).toEqual({ rows: 4, showThumbnails: true, thumbRows: 3 });
      expect(computeAttachmentStripRows({ count: 1, terminalHeight: 24, isFullscreen: true, isTTY: true, env: { KITTY_WINDOW_ID: "1", TERM: "xterm-kitty", TMUX: "1" }, hasGraphicsPosition: true })).toEqual({ rows: 1, showThumbnails: false, thumbRows: 0 });
      expect(computeAttachmentStripRows({ count: 1, terminalHeight: 24, isFullscreen: true, previewMode: "text", isTTY: true, env: { KITTY_WINDOW_ID: "1", TERM: "xterm-kitty" }, hasGraphicsPosition: true })).toEqual({ rows: 1, showThumbnails: false, thumbRows: 0 });

      const ui = mountInteractive(<TerminalImageGraphic attachment={att} cols={8} rows={3} row={10} col={2} previewMode="auto" active />, 80, 24);
      await vi.waitFor(() => expect(ui.raw()).toContain("\x1b_Ga=T,f=100,t=d,"));
      ui.stdout.writes.length = 0;
      ui.instance.unmount();
      expect(ui.raw()).toContain("\x1b_Ga=d,d=i,i=");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("persists imagePreview and copyOnSelect settings and displays queued image tags", () => {
    const updated = applySettingsPatch(structuredClone(DEFAULT_CONFIG), { imagePreview: "text", copyOnSelect: false });
    expect(updated.transcript).toEqual({ imagePreview: "text", copyOnSelect: false });
    const reloaded = parseConfig(JSON.parse(JSON.stringify(updated)));
    expect(reloaded.transcript).toEqual({ imagePreview: "text", copyOnSelect: false });

    const queue = mountInteractive(<QueuedMessages prompts={["Explain [Image #1] [Image #2]"]} width={60} />, 60, 8);
    expect(queue.frame()).toContain("[Image #1]");
    expect(queue.frame()).toContain("[Image #2]");
  });
});
