const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");

test("plan webview comments work on paragraphs and tight list items", () => {
  let provider;
  const disposable = { dispose() {} };
  const vscode = {
    EventEmitter: class { event = () => {}; },
    Uri: { joinPath: () => ({}) },
    workspace: {
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {} }),
      onDidChangeWorkspaceFolders: () => disposable,
      onDidChangeTextDocument: () => disposable,
    },
    window: {
      registerTreeDataProvider: () => disposable,
      registerCustomEditorProvider: (_view, editor) => { provider = editor; return disposable; },
    },
    commands: { registerCommand: () => disposable },
  };
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    return request === "vscode" ? vscode : originalLoad.call(this, request, parent, isMain);
  };
  const outDir = path.join(__dirname, "..", "out");
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(outDir)) delete require.cache[key];
  }
  let extension;
  try {
    extension = require(path.join(outDir, "extension.js"));
  } finally {
    Module._load = originalLoad;
  }

  extension.activate({ extensionUri: {}, subscriptions: [] });
  const webview = {
    options: {},
    cspSource: "test-source",
    asWebviewUri: () => "test-style",
    onDidReceiveMessage: () => disposable,
  };
  let state = { comments: { "0": { quote: "Intro paragraph.", text: "Existing feedback", section: "Plan" } } };
  let copied;
  provider.resolveCustomTextEditor(
    {
      getText: () => "# Plan\n\nIntro paragraph.\n\n## User Review\n\n> [!USER REVIEW]\n> 1. First decision\n> 2. Second decision\n\n## Risk\n\n- First risk\n- Second risk",
      uri: { toString: () => "plan" },
    },
    { webview, onDidDispose() {} },
  );
  const script = webview.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  assert.doesNotThrow(() => new vm.Script(script));
  assert.match(script, /\+ Comment/);

  const fileReference = script.slice(script.indexOf("const supportedExtensions"), script.indexOf("function makeFileIcon"));
  const result = vm.runInNewContext(`${fileReference}\nfileReference('src/main.ts#L12')`);
  assert.equal(result.href, "src/main.ts#L12");
  assert.equal(result.name, "main.ts");

  const errors = [];
  const dom = new JSDOM(webview.html, {
    url: "https://example.test",
    runScripts: "dangerously",
    beforeParse(window) {
      window.acquireVsCodeApi = () => ({
        getState: () => state,
        setState: value => { state = value; },
        postMessage: message => { copied = message; },
      });
      window.addEventListener("error", event => errors.push(event.message));
    },
  });
  assert.deepEqual(errors, []);
  const document = dom.window.document;
  const [review, risk] = document.querySelectorAll(".plan-section");
  const reviewItems = review.querySelectorAll("ol > li");
  const riskItems = risk.querySelectorAll("ul > li");
  assert.equal(reviewItems.length, 2);
  assert.equal(riskItems.length, 2);
  for (const item of [...reviewItems, ...riskItems]) {
    assert.ok(item.querySelector(":scope > .list-comment-tools > .comment-trigger"));
  }
  assert.equal(state.comments["0"].text, "Existing feedback");

  reviewItems[0].querySelector(".comment-trigger").click();
  const input = reviewItems[0].querySelector(".comment-input");
  assert.ok(input);
  input.value = "Clarify this decision";
  reviewItems[0].querySelector(".comment-actions button").click();
  assert.equal(state.comments["li-0"].quote, "First decision");
  assert.equal(state.comments["li-0"].text, "Clarify this decision");

  riskItems[0].querySelector(".comment-trigger").click();
  riskItems[0].querySelector(".comment-input").value = "Mitigate this risk";
  riskItems[0].querySelector(".comment-actions button").click();
  assert.equal(state.comments["li-2"].quote, "First risk");
  document.querySelector(".copy-comments").click();
  assert.equal(copied.count, 3);
  assert.match(copied.text, /\[User Review\][\s\S]*> First decision\n- Clarify this decision/);
  assert.match(copied.text, /\[Risk\][\s\S]*> First risk\n- Mitigate this risk/);
});

test("plan webview renders new pace-planning sections, callouts, badges, task lists, and line ranges", () => {
  let provider;
  const disposable = { dispose() {} };
  const vscode = {
    EventEmitter: class { event = () => {}; },
    Uri: { joinPath: () => ({}) },
    workspace: {
      createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {} }),
      onDidChangeWorkspaceFolders: () => disposable,
      onDidChangeTextDocument: () => disposable,
    },
    window: {
      registerTreeDataProvider: () => disposable,
      registerCustomEditorProvider: (_view, editor) => { provider = editor; return disposable; },
    },
    commands: { registerCommand: () => disposable },
  };
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    return request === "vscode" ? vscode : originalLoad.call(this, request, parent, isMain);
  };
  const outDir = path.join(__dirname, "..", "out");
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(outDir)) delete require.cache[key];
  }
  let extension;
  try {
    extension = require(path.join(outDir, "extension.js"));
  } finally {
    Module._load = originalLoad;
  }

  extension.activate({ extensionUri: {}, subscriptions: [] });
  const webview = {
    options: {},
    cspSource: "test-source",
    asWebviewUri: () => "test-style",
    onDidReceiveMessage: () => disposable,
  };
  let state = {};
  provider.resolveCustomTextEditor(
    {
      getText: () => [
        "# Multi-Agent Migration",
        "",
        "Move Pace core to a neutral contract.",
        "",
        "## User Review Required",
        "",
        "> [!IMPORTANT]",
        "> Confirm cross-agent routing policy.",
        "",
        "> [!CAUTION]",
        "> Legacy session IDs must not mix across runtimes.",
        "",
        "## Proposed Changes",
        "",
        "### Core Contract",
        "",
        "#### [NEW] [agent.ts](src/core/agent.ts#L10-L24)",
        "- Define neutral runner interface.",
        "",
        "#### [MODIFY] [runner.ts](src/core/runner.ts)",
        "- Switch to neutral contract.",
        "",
        "#### [DELETE] [legacy.ts](src/core/legacy.ts)",
        "- Remove deprecated wrapper.",
        "",
        "## Verification Plan",
        "",
        "### Automated Checks",
        "",
        "```bash",
        "npm test",
        "```",
        "",
        "### Acceptance Criteria",
        "- [ ] Core has no Codex protocol imports.",
        "- [x] Planning skill updated.",
      ].join("\n"),
      uri: { toString: () => "new-plan" },
    },
    { webview, onDidDispose() {} },
  );

  const errors = [];
  const dom = new JSDOM(webview.html, {
    url: "https://example.test",
    runScripts: "dangerously",
    beforeParse(window) {
      window.acquireVsCodeApi = () => ({
        getState: () => state,
        setState: value => { state = value; },
        postMessage: () => {},
      });
      window.addEventListener("error", event => errors.push(event.message));
    },
  });
  assert.deepEqual(errors, []);
  const document = dom.window.document;

  // TOC keeps h1-h3 and omits h4 file-change headers
  const tocLabels = [...document.querySelectorAll(".toc a")].map(a => a.textContent);
  assert.ok(tocLabels.includes("User Review Required"));
  assert.ok(tocLabels.includes("Core Contract"));
  assert.ok(!tocLabels.some(label => label.includes("agent.ts")));
  assert.ok(document.querySelector(".toc a.toc-review"));

  // Callouts render with semantic classes
  assert.ok(document.querySelector(".callout-important"));
  assert.ok(document.querySelector(".callout-caution"));
  assert.ok(document.querySelector(".plan-section.section-review"));

  // File-change badges and clickable range links
  const badges = [...document.querySelectorAll(".file-change-heading .change-badge")].map(el => el.textContent);
  assert.deepEqual(badges, ["NEW", "MODIFY", "DELETE"]);
  const agentLink = document.querySelector(".file-change-heading a.file-reference");
  assert.equal(agentLink?.getAttribute("href"), "src/core/agent.ts#L10-L24");
  assert.equal(agentLink?.textContent, "agent.ts");

  // Code block language label
  assert.equal(document.querySelector("pre")?.dataset.lang, "bash");

  // Task list checkboxes and clean comment quotes
  const taskItems = [...document.querySelectorAll("li.task-item")];
  assert.equal(taskItems.length, 2);
  assert.equal(taskItems[0].querySelector(".task-checkbox")?.checked, false);
  assert.equal(taskItems[1].querySelector(".task-checkbox")?.checked, true);
  assert.ok(taskItems[1].classList.contains("task-done"));

  taskItems[0].querySelector(".comment-trigger").click();
  taskItems[0].querySelector(".comment-input").value = "Also check UI imports";
  taskItems[0].querySelector(".comment-actions button").click();
  const commentEntry = Object.values(state.comments)[0];
  assert.equal(commentEntry.quote, "Core has no Codex protocol imports.");
  assert.equal(commentEntry.text, "Also check UI imports");
});
