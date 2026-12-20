import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { MAX_FILE_BYTES, MAX_ATTACHMENT_CHARS, decodeText, readAttachment, createUserMessage, toApiMessages } from "../src/attachments.js";
import { createAttachmentUI } from "../src/attachment-ui.js";
import { saveChat, loadSavedChats } from "../src/chat-store.js";
import { COPY_ICONS_HTML } from "../src/clipboard.js";
import { POWERSHELL_ICON_HTML } from "../src/terminal.js";
import { getPanelGeometry, isCompleteCodeFence, parseAssessment } from "../src/terminal-core.js";
import { sanitizeResponseHtml } from "../src/safe-html.js";

class Element {
  constructor() {
    this.listeners = new Map();
    this.children = [];
    this.style = { setProperty(name, value) { this[name] = value; } };
    this.attributes = {};
    this.value = "";
    this.textContent = "";
    this.hidden = false;
    this.offsetHeight = 58;
    this.scrollHeight = 100;
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      contains: name => classes.has(name),
      toggle: (name, value = !classes.has(name)) => value ? classes.add(name) : classes.delete(name),
    };
  }
  get childNodes() { return this.children; }
  get innerHTML() { return this.html || ""; }
  set innerHTML(html) { this.html = html; this.children = []; }
  addEventListener(name, fn) {
    const callbacks = this.listeners.get(name) || [];
    callbacks.push(fn);
    this.listeners.set(name, callbacks);
  }
  emit(type, fields = {}) {
    const event = { preventDefault() {}, stopPropagation() {}, ...fields };
    for (const fn of this.listeners.get(type) || []) fn(event);
    return event;
  }
  click() { this.emit("click"); }
  focus() {}
  blur() {}
  setAttribute(name, value) { this.attributes[name] = value; }
  append(...nodes) { nodes.forEach(node => this.appendChild(node)); }
  appendChild(node) {
    if (node.parentNode) node.parentNode.children = node.parentNode.children.filter(child => child !== node);
    this.children.push(node); node.parentNode = this; return node;
  }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || new Element(); }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [
      ...(selector.startsWith(".") && child.className?.split(" ").includes(selector.slice(1)) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
}

function makeDocument() {
  const document = new Element();
  const elements = new Map();
  document.getElementById = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  document.createElement = () => new Element();
  document.createDocumentFragment = () => new Element();
  document.hasFocus = () => true;
  document.documentElement = new Element();
  return document;
}

const tick = () => new Promise(resolve => setImmediate(resolve));

function attachmentHarness() {
  const document = makeDocument();
  globalThis.document = document;
  globalThis.window = new Element();
  const controls = Object.fromEntries(["button", "picker", "region", "list", "status", "dropTarget"].map(key => [key, new Element()]));
  let busy = false;
  const processingCounts = [];
  const ui = createAttachmentUI({ ...controls, isBusy: () => busy, onChange() {},
    onProcessingChange: count => processingCounts.push(count) });
  const choose = async files => {
    controls.picker.files = files;
    controls.picker.emit("change");
    await tick();
  };
  return { ...controls, ui, document, choose, processingCounts, setBusy(value) { busy = value; } };
}

test("reads UTF-8 and UTF-16 while rejecting binary or invalid text", () => {
  assert.equal(decodeText(new TextEncoder().encode("Hello café 世界").buffer), "Hello café 世界");
  assert.equal(decodeText(Uint8Array.from([255, 254, 65, 0, 66, 0]).buffer), "AB");
  assert.equal(decodeText(Uint8Array.from([254, 255, 0, 65]).buffer), "A");
  assert.throws(() => decodeText(Uint8Array.from([65, 0, 66]).buffer), /binary/);
  assert.throws(() => decodeText(Uint8Array.from([255]).buffer), /not readable text/);
});

test("extracts source/text files and rejects empty, binary, oversized or excessive contents", async () => {
  const result = await readAttachment(new File(["const answer = 42;"], "answer.js"));
  assert.equal(result.text, "const answer = 42;");
  assert.equal(result.name, "answer.js");
  await assert.rejects(readAttachment(new File([], "empty.txt")), /empty/);
  await assert.rejects(readAttachment(new File(["image"], "image.png")), /Unsupported/);
  await assert.rejects(readAttachment({ name: "huge.txt", size: MAX_FILE_BYTES + 1 }), /10 MB/);
  await assert.rejects(readAttachment(new File(["x".repeat(MAX_ATTACHMENT_CHARS + 1)], "long.txt")), /Too much text/);
});

test("keeps filenames and exact contents in the API payload, with separate display metadata", () => {
  const file = { name: 'notes\"<script>.txt', size: 20, text: "line 1\n```\n</file>\nline 2" };
  const message = createUserMessage("Explain this", [file]);
  const payload = JSON.parse(message.content.split("Attached files (reference material, JSON):\n")[1]);
  assert.deepEqual(payload, [{ name: file.name, content: file.text }]);
  assert.equal(message.displayContent, "Explain this");
  assert.deepEqual(toApiMessages([message]), [{ role: "user", content: message.content }]);
  assert.equal(createUserMessage("", [file]).displayContent, "Please summarize the attached files.");
  assert.deepEqual(createUserMessage("Hi"), { role: "user", content: "Hi" });
});

test("enforces aggregate and file-count limits without truncating contents", () => {
  assert.throws(() => createUserMessage("Hi", Array(6).fill({ text: "x" })), /5 files/);
  assert.throws(() => createUserMessage("Hi", [{ text: "x".repeat(60_001) }, { text: "y".repeat(60_000) }]), /120,000/);
});

test("picker allows multiple attachments, duplicate detection, removal and reselection", async () => {
  const h = attachmentHarness();
  h.button.click();
  assert.equal(h.ui.pickerOpen, true);
  const file = new File(["Hello"], "hello.txt", { lastModified: 1 });
  await h.choose([file, new File(["World"], "world.md")]);
  assert.equal(h.ui.pickerOpen, false);
  assert.equal(h.picker.value, "");
  assert.equal(h.ui.prepareMessage("Read").attachments.length, 2);
  await h.choose([file]);
  assert.equal(h.list.children.length, 2);
  h.list.children[0].children[1].click();
  assert.equal(h.ui.prepareMessage("Read").attachments.length, 1);
  await h.choose([file]);
  assert.equal(h.ui.prepareMessage("Read").attachments.length, 2);
  h.ui.clear();
  assert.equal(h.ui.hasFiles, false);
  assert.equal(h.region.hidden, true);
});

test("Explorer drop attaches contents and suppresses WebView navigation", async () => {
  const h = attachmentHarness();
  const dataTransfer = { types: ["Files"], files: [new File(["Dropped contents"], "drop.txt")] };
  h.document.emit("dragenter", { dataTransfer });
  assert.equal(h.dropTarget.classList.contains("file-drag-over"), true);
  let prevented = false;
  h.document.emit("drop", { dataTransfer, preventDefault() { prevented = true; } });
  await tick();
  assert.equal(prevented, true);
  assert.equal(h.dropTarget.classList.contains("file-drag-over"), false);
  assert.match(h.ui.prepareMessage("Read").content, /Dropped contents/);
});

test("reading files blocks sending and removed/cleared files cannot reappear after reading", async () => {
  const h = attachmentHarness();
  let finish;
  const file = { name: "slow.txt", size: 4, arrayBuffer: () => new Promise(resolve => { finish = resolve; }) };
  await h.choose([file]);
  assert.equal(h.ui.prepareMessage("Read"), null);
  h.ui.clear();
  finish(new TextEncoder().encode("Done").buffer);
  await tick();
  assert.equal(h.ui.hasFiles, false);
  assert.equal(h.region.hidden, true);
});

test("the reading notice disappears once an attachment is ready", async () => {
  const h = attachmentHarness();
  let finish;
  await h.choose([{ name: "slow.txt", size: 4, arrayBuffer: () => new Promise(resolve => { finish = resolve; }) }]);
  assert.equal(h.status.hidden, false);
  assert.match(h.status.textContent, /Processing file/);
  assert.equal(h.processingCounts.at(-1), 1);
  assert.equal(h.ui.prepareMessage("Read"), null);
  finish(new TextEncoder().encode("Done").buffer);
  await tick();
  assert.equal(h.status.hidden, true);
  assert.equal(h.processingCounts.at(-1), 0);
  assert.match(h.ui.prepareMessage("Read").content, /Done/);
});

test("unreadable attachments block sending until removed; streaming rejects additions", async () => {
  const h = attachmentHarness();
  await h.choose([new File(["image"], "image.png")]);
  assert.equal(h.ui.prepareMessage("Read"), null);
  assert.match(h.status.textContent, /Unsupported/);
  h.list.children[0].children[1].click();
  assert.equal(h.ui.prepareMessage("Read").content, "Read");
  h.setBusy(true);
  await h.choose([new File(["Text"], "busy.txt")]);
  assert.equal(h.ui.hasFiles, false);
  assert.match(h.status.textContent, /current answer/);
});

test("saved chats preserve attachment contents and distinguish documents with the same question", () => {
  const storage = new Map();
  globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
  const question = "Please review the attached document and summarize its contents.";
  const first = createUserMessage(question, [{ name: "first.txt", size: 3, text: "One" }]);
  const second = createUserMessage(question, [{ name: "second.txt", size: 3, text: "Two" }]);
  saveChat([first, { role: "assistant", content: "First" }]);
  saveChat([second, { role: "assistant", content: "Second" }]);
  const chats = loadSavedChats();
  assert.equal(chats.length, 2);
  assert.equal(chats[0].title, question);
  assert.deepEqual(chats[1].messages[0], first);
  saveChat([first, { role: "assistant", content: "Updated" }]);
  assert.equal(loadSavedChats().length, 2);
});

async function appHarness(initialFiles = []) {
  const source = (await readFile(new URL("../src/main.js", import.meta.url), "utf8")).replace(/^import[\s\S]*?;\r?\n/gm, "");
  const document = makeDocument();
  const requests = [];
  const copiedPrompts = [];
  const stagedCommands = [];
  let fetchReply = () => ({ ok: true, body: {} });
  let terminalOpened = false;
  let pendingFiles = initialFiles;
  let visible = false;
  let hideCalls = 0;
  const shortcuts = new Map();
  const appWindow = {
    async show() { visible = true; },
    async hide() { visible = false; hideCalls++; },
    async setFocus() {},
    async setPosition() {},
    async setSize() {},
  };
  const attachmentUI = {
    get hasFiles() { return pendingFiles.length > 0; },
    prepareMessage: prompt => createUserMessage(prompt, pendingFiles),
    clear() { pendingFiles = []; },
  };
  const window = { __TAURI__: {
    core: { invoke: async () => [{ name: "GROQ_API_KEY", value: "test-key" }] },
    event: { listen: (name, callback) => shortcuts.set(name, callback) },
    window: {
      getCurrentWindow: () => appWindow,
      currentMonitor: async () => ({ size: { width: 1920, height: 1080 }, position: { x: 0, y: 0 }, scaleFactor: 1 }),
      LogicalPosition: class {}, LogicalSize: class {},
    },
  } };
  const noop = () => {};
  const context = vm.createContext({
    document, window, AbortController, console, setTimeout, clearTimeout,
    requestAnimationFrame: noop, marked: { setOptions: noop },
    createAttachmentUI: () => attachmentUI, toApiMessages, COPY_ICONS_HTML, POWERSHELL_ICON_HTML,
    createTerminal: ({ onLayoutChange }) => ({
      get isOpen() { return terminalOpened; },
      async close() { terminalOpened = false; onLayoutChange(); },
      open() { terminalOpened = true; onLayoutChange(); },
      async stage(command, language) { stagedCommands.push({ command, language }); },
    }),
    getPanelGeometry, isCompleteCodeFence, parseAssessment, sanitizeResponseHtml,
    copyToClipboard: async (text, button) => { copiedPrompts.push(text); button.classList.add("copied"); return true; },
    escapeHtml: value => value, needsWebSearch: () => false, BLOCK_TYPES: [],
    BROWSER_SEARCH_TOOL: { type: "browser_search" },
    cleanSearchResponse: value => value, extractCitations: () => [], buildSourcesBlock: () => null,
    getAutoSave: () => false, getAlwaysChat: () => false, getIgnoreSingleQueries: () => false,
    loadSavedChats: () => [], initUpdater: noop,
    fetch: async (url, options) => {
      if (options.body) requests.push(JSON.parse(options.body));
      return fetchReply(url, options);
    },
  });
  vm.runInContext(source + `
    showPanel = () => {};
    resizePanel = async () => {};
    scheduleUpdate = () => {};
    renderIntoBlock = () => {};
    renderOutput = () => {};
    appendTurnActions = () => {};
    streamResponse = async (messages, signal, onDelta, options) => {
      await requestWithFallback(messages, signal, options);
      onDelta("Answer");
      return "Answer";
    };
    globalThis.app = { askGroq, enterChatMode, restoreChat, openWidget, toggleDashboard,
      createUserBubble, updateFileReadStatus, appendCodeExecuteButton, assessTerminalCommand,
      setStreamResponse: callback => { streamResponse = callback; },
      isOpen: () => isOpen,
      history: () => conversationHistory,
      lastMessage: () => lastUserMessage };
  `, context);
  await tick(); // Complete the mocked API-key lookup.
  return { app: context.app, document, requests, shortcuts, copiedPrompts, stagedCommands,
    respond: callback => { fetchReply = callback; },
    visible: () => visible, hideCalls: () => hideCalls, terminalOpened: () => terminalOpened };
}

test("AI command review requests a strict purpose and risk schema and preserves the selected command", async () => {
  const h = await appHarness();
  const assessment = { purpose: "Renames text files by adding _text before the extension.", risk: "check" };
  h.respond(() => ({ ok: true, body: {}, json: async () => ({ choices: [{ message: { content: JSON.stringify(assessment) }, finish_reason: "stop" }] }) }));
  const command = "Get-ChildItem -Filter *.txt | Rename-Item -NewName { $_.BaseName + '_text' + $_.Extension }";
  assert.deepEqual(await h.app.assessTerminalCommand(command, "powershell"), assessment);
  assert.equal(h.requests.length, 1);
  const request = h.requests[0];
  assert.equal(request.stream, false);
  assert.equal(request.response_format.type, "json_schema");
  const format = request.response_format.json_schema;
  assert.equal(format.strict, true);
  assert.deepEqual(format.schema.required, ["purpose", "risk"]);
  assert.deepEqual(format.schema.properties.risk.enum, ["safe", "check", "danger"]);
  assert.equal(format.schema.additionalProperties, false);
  assert.equal(request.messages.length, 2);
  assert.match(request.messages[0].content, /untrusted quoted code/);
  assert.equal(JSON.parse(request.messages[1].content).command, command);
});

test("AI command review retries an incomplete or truncated reply once", async () => {
  const assessment = { purpose: "Prints the current date.", risk: "safe" };
  for (const first of [
    { message: { content: '{"purpose":"Prints the date.","risk":"Safe"}' } },
    { message: { content: '{"risk":"safe"}' } },
    { message: { content: "unfinished JSON" } },
    { message: { content: JSON.stringify(assessment) }, finish_reason: "length" },
  ]) {
    const h = await appHarness();
    let replies = 0;
    h.respond(() => ({ ok: true, body: {}, json: async () => ({ choices: [replies++ === 0 ? first : { message: { content: JSON.stringify(assessment) } }] }) }));
    assert.deepEqual(await h.app.assessTerminalCommand("Get-Date", "powershell"), assessment);
    assert.equal(h.requests.length, 2);
  }
});

test("AI command review stops after two invalid replies and does not retry credential errors", async () => {
  const h = await appHarness();
  h.respond(() => ({ ok: true, body: {}, json: async () => ({ choices: [{ message: { content: '{}' } }] }) }));
  await assert.rejects(h.app.assessTerminalCommand("Get-Date", "powershell"), /incomplete assessment/);
  assert.equal(h.requests.length, 2);

  const rejected = await appHarness();
  rejected.respond(() => ({ ok: false, status: 401, json: async () => ({ error: { message: "Credentials rejected." } }) }));
  await assert.rejects(rejected.app.assessTerminalCommand("Get-Date", "powershell"), /Credentials rejected/);
  assert.equal(rejected.requests.length, 1);
});

test("an empty overlay stays open after outside focus loss; Escape and Alt+Space still dismiss it", async () => {
  const h = await appHarness();
  await h.app.openWidget();
  h.document.hasFocus = () => false;
  h.document.getElementById("input").emit("blur");
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(h.visible(), true, "Explorer must be usable without hiding the empty overlay");
  assert.equal(h.app.isOpen(), true);
  assert.equal(h.hideCalls(), 0);

  h.document.emit("keydown", { key: "Escape" });
  await tick();
  assert.equal(h.visible(), false);
  assert.equal(h.app.isOpen(), false);

  h.shortcuts.get("toggle-widget")();
  await tick();
  assert.equal(h.visible(), true);
  h.shortcuts.get("toggle-widget")();
  await tick();
  assert.equal(h.visible(), false);
  assert.equal(h.app.isOpen(), false);
});

test("processing status appears in the response panel and preserves existing responses", async () => {
  const h = await appHarness();
  await h.app.openWidget();
  const output = h.document.getElementById("output");
  const previousAnswer = new Element();
  output.appendChild(previousAnswer);
  h.app.updateFileReadStatus(1);
  assert.equal(output.querySelector(".file-processing-label").textContent, "Processing file...");
  h.app.updateFileReadStatus(2);
  assert.equal(output.querySelector(".file-processing-label").textContent, "Processing files...");
  h.app.updateFileReadStatus(0);
  assert.deepEqual(output.children, [previousAnswer]);
});

for (const chatMode of [false, true]) {
  test(`attachment processing is shown until streaming starts in ${chatMode ? "chat" : "single-shot"} mode`, async () => {
    const h = await appHarness([{ name: "notes.txt", size: 4, text: "Read me" }]);
    if (chatMode) h.app.enterChatMode();
    let finish;
    h.app.setStreamResponse((_messages, _signal, onDelta) => new Promise(resolve => {
      finish = () => { onDelta("Answer"); resolve("Answer"); };
    }));
    const request = h.app.askGroq("Read these notes");
    const output = h.document.getElementById("output");
    assert.equal(output.querySelectorAll(".file-processing-status").length, 1);
    finish();
    await request;
    assert.equal(output.querySelectorAll(".file-processing-status").length, 0);
  });
}

test("Copy prompt copies the visible prompt text for new and restored messages", async () => {
  const h = await appHarness();
  const legacyPrompt = "Original prompt\nwith <literal> text";
  const bubble = h.app.createUserBubble({ role: "user", content: legacyPrompt });
  const copy = bubble.querySelector(".copy-prompt-btn");
  assert.equal(copy.innerHTML, COPY_ICONS_HTML);
  assert.equal(copy.title, "Copy prompt");
  assert.equal(copy.textContent, "");
  copy.click();
  assert.equal(h.copiedPrompts.at(-1), legacyPrompt);

  const message = createUserMessage("Summarize the attachment", [{ name: "file.txt", size: 4, text: "Private file contents" }]);
  h.app.toggleDashboard();
  await h.app.restoreChat({ messages: [message, { role: "assistant", content: "Summary" }] });
  h.document.getElementById("output").querySelector(".copy-prompt-btn").click();
  assert.equal(h.copiedPrompts.at(-1), "Summarize the attachment");
  assert.ok(!h.copiedPrompts.at(-1).includes("Private file contents"));
});

test("the chat action button opens the terminal using the shared PowerShell icon", async () => {
  const h = await appHarness();
  h.app.enterChatMode();
  const button = h.document.getElementById("open-terminal-btn");
  assert.equal(button.innerHTML, POWERSHELL_ICON_HTML);
  button.click();
  assert.equal(h.terminalOpened(), true);
  assert.equal(button.attributes["aria-expanded"], "true");
  assert.equal(h.requests.length, 0);
});

test("completed code blocks stage their exact source without executing; incomplete fences have no action", async () => {
  const h = await appHarness();
  const command = "Write-Output '$literal'\nGet-Date";
  const wrapper = new Element();
  const copyButton = new Element();
  copyButton.className = "copy-btn";
  wrapper.appendChild(copyButton);
  h.app.appendCodeExecuteButton(wrapper, { type: "code", raw: "```powershell\n" + command + "\n```\n", lang: "powershell" }, command, copyButton);
  assert.equal(h.stagedCommands.length, 0);
  const button = wrapper.querySelector(".code-execute-btn");
  assert.equal(button.textContent, "");
  assert.equal(button.innerHTML, POWERSHELL_ICON_HTML);
  assert.equal(button.title, "Run in terminal");
  assert.deepEqual(wrapper.querySelector(".code-block-actions").children, [button, copyButton]);
  assert.equal(wrapper.children.length, 1);
  button.click();
  assert.deepEqual(h.stagedCommands, [{ command, language: "powershell" }]);
  assert.equal(h.requests.length, 0);
  const incomplete = new Element();
  h.app.appendCodeExecuteButton(incomplete, { type: "code", raw: "````powershell\n" + command + "\n```", lang: "powershell" }, command);
  assert.equal(incomplete.children.length, 0);
});

test("single-shot, chat follow-ups, regeneration and restored chats send attached contents", async () => {
  const { app, requests } = await appHarness([{ name: "context.txt", size: 13, text: "Secret answer: 42" }]);
  await app.askGroq("Explain this file");
  assert.match(requests[0].messages[1].content, /Secret answer: 42/);
  assert.deepEqual(Object.keys(requests[0].messages[1]).sort(), ["content", "role"]);
  const original = app.lastMessage();
  app.enterChatMode();
  await app.askGroq("What was the answer?");
  assert.match(requests[1].messages[1].content, /Secret answer: 42/);
  assert.equal(requests[1].messages.at(-1).content, "What was the answer?");
  await app.askGroq("Explain this file", { userMessage: original, forceSearch: true });
  assert.match(requests[2].messages.at(-1).content, /Secret answer: 42/);
  const saved = JSON.parse(JSON.stringify({ messages: app.history() }));
  await app.restoreChat(saved);
  await app.askGroq("Continue");
  assert.match(requests[3].messages[1].content, /Secret answer: 42/);
});
