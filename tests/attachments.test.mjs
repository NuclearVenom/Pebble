import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { MAX_FILE_BYTES, MAX_ATTACHMENT_CHARS, decodeText, readAttachment, createUserMessage, toApiMessages } from "../src/attachments.js";
import { createAttachmentUI } from "../src/attachment-ui.js";
import { createScovil, makeLocalMessage, withScovilHelp } from "../src/scovil.js";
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
  contains(el) { return this === el || this.children.some(child => child.contains(el)); }
  showModal() { this.open = true; }
  close() { this.open = false; this.emit("close"); }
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

function attachmentHarness(hasScovil = () => false) {
  const document = makeDocument();
  globalThis.document = document;
  globalThis.window = new Element();
  const controls = Object.fromEntries(["button", "picker", "region", "list", "status", "dropTarget"].map(key => [key, new Element()]));
  let busy = false;
  const processingCounts = [];
  const ui = createAttachmentUI({ ...controls, hasScovil, isBusy: () => busy, onChange() {},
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

async function appHarness(initialFiles = [], scovilStatus = {}, install, manage, update, view) {
  const source = (await readFile(new URL("../src/main.js", import.meta.url), "utf8")).replace(/^import[\s\S]*?;\r?\n/gm, "");
  const document = makeDocument();
  document.defaultView = view;
  document.getElementById("scovil-options").hidden = true;
  document.getElementById("scovil-faq").hidden = true;
  document.getElementById("scovil-tools").hidden = true;
  document.getElementById("scovil-progress").hidden = true;
  const requests = [];
  const copiedPrompts = [];
  const stagedCommands = [];
  const nativeCalls = [];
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
    prepareMessage: prompt => pendingFiles[0] instanceof File
      ? makeLocalMessage(prompt, pendingFiles) : createUserMessage(prompt, pendingFiles),
    clear() { pendingFiles = []; },
  };
  const window = { __TAURI__: {
    core: { invoke: async (command, body, options) => {
      nativeCalls.push({ command, body, options });
      if (command === "scovil_status") return scovilStatus;
      if (command === "scovil_check_update") return update(command);
      if (command === "scovil_update") {
        scovilStatus = await update(command, body);
        return scovilStatus;
      }
      if (command === "scovil_install") {
        const edition = options.headers["x-scovil-edition"];
        scovilStatus = install ? await install(edition) : { edition, version: "0.1.0" };
        return scovilStatus;
      }
      if (command === "scovil_inventory" || command === "scovil_change_tool") {
        if (manage) return manage(command, body);
        return { edition: scovilStatus.edition, packages: { pdf: ["pdf.merge"] }, installed: ["pdf"], storageBytes: 12340000 };
      }
      if (command === "scovil_uninstall") return {};
      if (command === "scovil_run") return [{ name: "merged (1).pdf", bytes: 755 }];
      return [{ name: "GROQ_API_KEY", value: "test-key" }];
    } },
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
    createAttachmentUI: () => attachmentUI, createScovil, withScovilHelp, toApiMessages, COPY_ICONS_HTML, POWERSHELL_ICON_HTML,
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
      answer: () => fullText,
      lastMessage: () => lastUserMessage };
  `, context);
  await tick(); // Complete the mocked API-key lookup.
  return { app: context.app, document, requests, shortcuts, copiedPrompts, stagedCommands, nativeCalls,
    respond: callback => { fetchReply = callback; },
    visible: () => visible, hideCalls: () => hideCalls, terminalOpened: () => terminalOpened };
}

test("Scovil keeps binary uploads local and respects normal attachment limits", async () => {
  const h = attachmentHarness(() => true);
  const image = new File(["raw bytes"], "photo.png");
  const pdf = new File(["scanned document"], "scan.pdf");
  await h.choose([image, pdf]);
  const message = h.ui.prepareMessage("Make a PDF");
  assert.deepEqual(message.localFiles, [image, pdf]);
  assert.doesNotMatch(JSON.stringify(message), /raw bytes|scanned document|localFiles/);
  await h.choose([{ name: "huge.mp4", size: MAX_FILE_BYTES + 1 }]);
  assert.equal(h.ui.prepareMessage("Compress"), null);
  assert.match(h.status.textContent, /10 MB/);
});

test("documents attached before uninstall still reach the deferred reader", async () => {
  let installed = true;
  const h = attachmentHarness(() => installed);
  const file = new File(["private note"], "notes.txt");
  await h.choose([file]);
  installed = false;
  const message = h.ui.prepareMessage("Summarize this");
  assert.deepEqual(message.localFiles, [file]);
  assert.doesNotMatch(JSON.stringify(message), /private note/);
});

test("Scovil FAQ fits to the right across monitor widths, including with the terminal", () => {
  for (const width of [640, 800, 1024, 1280, 1366, 1920]) {
    for (const terminal of [true, false]) {
      const panel = getPanelGeometry((width - 560) / 2, width, terminal);
      const layout = withScovilHelp(panel, width);
      assert.ok(layout.x >= 0 && layout.x + layout.windowWidth <= width);
      assert.ok(layout.dashboardOffset >= 0);
      assert.ok(layout.dashboardOffset + layout.dashboardWidth + 12 + layout.helpWidth <= layout.windowWidth);
      assert.ok(layout.helpWidth >= 240);
      if (width >= 1366 && !terminal) assert.equal(layout.x, panel.x);
      if (terminal) assert.equal(layout.columnWidth, panel.columnWidth);
    }
  }
});

test("Scovil disclosure and FAQ close independently and reset when Pebble is hidden", async () => {
  const h = await appHarness();
  await h.app.openWidget();
  h.app.toggleDashboard();
  const get = id => h.document.getElementById("scovil-" + id);
  assert.equal(get("options").hidden, true);
  get("toggle").click();
  assert.equal(get("toggle").attributes["aria-expanded"], "true");
  assert.equal(get("options").hidden, false);
  get("info").click();
  assert.equal(get("faq").hidden, false);
  assert.equal(get("info").attributes["aria-expanded"], "true");
  h.document.emit("keydown", { key: "Escape" });
  await tick();
  assert.equal(h.visible(), true, "the dialog owns Escape");
  assert.equal(get("faq").hidden, true);
  get("info").click();
  h.document.getElementById("capsule").emit("click", { target: get("core") });
  assert.equal(get("faq").hidden, true);
  get("info").click();
  get("close").click();
  assert.equal(get("faq").hidden, true);
  assert.equal(get("options").hidden, false);
  get("toggle").click();
  assert.equal(get("options").hidden, true);
  get("toggle").click();
  get("info").click();
  h.shortcuts.get("toggle-widget")();
  await tick();
  assert.equal(get("faq").hidden, true);
  assert.equal(get("options").hidden, true);
  assert.equal(get("toggle").attributes["aria-expanded"], "false");
  assert.ok(!h.nativeCalls.some(c => c.command === "scovil_install"));
});

test("one click tracks real bytes and ETA until setup returns, ignoring stale events", async () => {
  let finish;
  const h = await appHarness([], {}, () => new Promise(resolve => { finish = resolve; }));
  const get = id => h.document.getElementById("scovil-" + id);
  const report = (edition, downloaded, etaSeconds) => h.shortcuts.get("scovil-install-progress")({
    payload: { edition, downloaded, total: 4000000, etaSeconds },
  });
  get("toggle").click();
  get("air").click();
  await tick();
  assert.equal(get("progress").hidden, false);
  assert.equal(get("core").disabled, true);
  assert.equal(get("core").hidden, true);
  assert.equal(get("air").hidden, true);
  assert.equal(get("heading").textContent, "Setting up Scovil");
  report("air", 0, null);
  assert.match(get("eta").textContent, /Estimating/);
  report("air", 1000000, 6);
  assert.equal(get("bar").value, 25);
  assert.match(get("amount").textContent, /1.00 of 4.00 MB/);
  assert.match(get("eta").textContent, /6 s/);
  report("core", 3500000, 1);
  assert.equal(get("bar").value, 25);
  report("air", 4000000, 0);
  assert.equal(get("bar").value, 100);
  assert.match(get("status").textContent, /Setting up/);
  finish({ edition: "air", version: "0.1.0" });
  await tick();
  assert.equal(get("progress").hidden, true);
  assert.equal(get("heading").children.at(-1).textContent, "Air");
  assert.match(get("status").textContent, /Ready/);
  report("air", 1000, 23);
  assert.equal(get("bar").value, 100);
});

test("a failed download retains the prior edition and lets the user retry", async () => {
  const h = await appHarness([], { edition: "air", installed: ["air"] }, async () => { throw Error("Connection lost"); });
  const get = id => h.document.getElementById("scovil-" + id);
  get("core").click();
  await tick();
  assert.equal(get("progress").hidden, true);
  assert.equal(get("core").disabled, false);
  assert.equal(get("air").hidden, true);
  assert.equal(get("core-label").textContent, "Switch to Core");
  assert.match(get("note").textContent, /Connection lost/);
});

test("dashboard installs either edition and indicates which is active", async () => {
  const h = await appHarness();
  h.document.getElementById("scovil-toggle").click();
  for (const edition of ["air", "core"]) {
    const button = h.document.getElementById("scovil-" + edition);
    button.click();
    await tick();
    const call = h.nativeCalls.findLast(c => c.command === "scovil_install");
    assert.equal(call.command, "scovil_install");
    assert.equal(call.options.headers["x-scovil-edition"], edition);
    assert.equal(button.hidden, true);
    assert.equal(button.disabled, true);
    assert.equal(h.document.getElementById("scovil-uninstall").hidden, false);
    button.click();
    await tick();
    assert.equal(h.nativeCalls.findLast(c => c.command === "scovil_install"), call, "an active edition cannot be reinstalled by clicking");
  }
  assert.equal(h.document.getElementById("scovil-air").disabled, false);
});

const scovilStatus = { edition: "core", version: "0.1.0", tools: "pdf.merge(inputs,output)" };

test("Core lists local tools and storage, and only Yes removes the installation", async () => {
  const h = await appHarness([], scovilStatus);
  const get = id => h.document.getElementById("scovil-" + id);
  get("toggle").click();
  await tick();
  assert.equal(get("air-label").textContent, "Switch to Air");
  assert.equal(get("device-count").textContent, "1 tool on device");
  assert.ok(get("cloud").hidden);
  get("counts").click();
  assert.equal(get("tools").hidden, false);
  assert.equal(get("storage").textContent, "12.34 MB used");
  assert.equal(get("groups").querySelectorAll(".scovil-remove").length, 0);
  const disclosure = get("groups").querySelector(".scovil-disclosure");
  disclosure.click();
  assert.equal(disclosure.attributes["aria-expanded"], "true");
  assert.equal(get("groups").querySelector(".scovil-operation-list").textContent, "pdf.merge");
  get("uninstall").click();
  assert.ok(get("confirm").open && get("tools").hidden);
  assert.ok(get("uninstall").classList.contains("engaged"));
  get("no").click();
  assert.ok(!get("uninstall").classList.contains("engaged"));
  get("yes").click();
  assert.ok(!h.nativeCalls.some(c => c.command === "scovil_uninstall"));
  get("uninstall").click();
  get("yes").click();
  await tick();
  assert.equal(h.nativeCalls.filter(c => c.command === "scovil_uninstall").length, 1);
  assert.equal(get("heading").textContent, "Install Scovil");
  assert.ok(get("management").hidden && get("uninstall").hidden);
  assert.ok(get("update").hidden);
  assert.ok(!get("air").hidden && !get("core").hidden);
});

const air = { ...scovilStatus, edition: "air" };
const inventory = { edition: "air", packages: { images: ["image.resize", "image.crop"], pdf: ["pdf.merge"], media: ["media.wav"] },
  installed: ["images"], storageBytes: 8510000 };

test("Air and Core switches keep the requested button and show only current package progress", async () => {
  let finish;
  const h = await appHarness([], air, () => new Promise(resolve => { finish = resolve; }));
  const get = id => h.document.getElementById("scovil-" + id);
  get("toggle").click();
  await tick();
  for (const edition of ["core", "air"]) {
    get(edition).click();
    await tick();
    assert.equal(get("progress").hidden, false);
    assert.equal(get("editions").hidden, false);
    assert.equal(get(edition).hidden, false);
    assert.equal(get(edition + "-label").textContent, edition === "core" ? "Switching to Core" : "Switching to Air");
    assert.ok(get(edition).classList.contains("engaged"));
    assert.ok(get("update").disabled);
    assert.match(get("amount").textContent, edition === "core" ? /Installing all tools/ : /Removing all tools/);
    assert.ok(get("uninstall").disabled && get(edition).disabled);
    const report = target => h.shortcuts.get("scovil-switch-progress")({
      payload: { edition: target, completed: 3, total: 7, id: "pdf" },
    });
    report(edition === "air" ? "core" : "air");
    assert.equal(get("bar").value, 0);
    report(edition);
    assert.equal(get("bar").value, 42);
    assert.equal(get("status").textContent, edition === "core" ? "Installing PDF…" : "Removing PDF…");
    assert.match(get("eta").textContent, /3 of 7/);
    finish({ edition, version: "0.1.0" });
    await tick();
    assert.equal(get("progress").hidden, true);
    assert.equal(get("uninstall").disabled, false);
    assert.equal(get(edition).hidden, true);
    report(edition);
    assert.match(get("status").textContent, /Ready/);
  }
});

function updateView(storage = new Map()) {
  const timers = new Map();
  let id = 0;
  return {
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    setTimeout(fn, ms) { timers.set(++id, { fn, ms }); return id; },
    clearTimeout(key) { timers.delete(key); },
    delays: () => [...timers.values()].map(t => t.ms),
    fire() {
      assert.equal(timers.size, 1);
      const [key, timer] = timers.entries().next().value;
      timers.delete(key);
      return timer.fn();
    },
  };
}

test("automatic checks only run with Scovil installed and stop at uninstall", async () => {
  const view = updateView();
  const h = await appHarness([], {}, undefined, undefined, () => null, view);
  const get = id => h.document.getElementById("scovil-" + id);
  assert.deepEqual(view.delays(), []);
  get("toggle").click();
  get("air").click();
  await tick();
  assert.deepEqual(view.delays(), [3000]);
  await view.fire();
  assert.deepEqual(view.delays(), [6 * 60 * 60 * 1000]);
  assert.equal(get("update-label").textContent, "Check for Scovil Updates");
  get("uninstall").click();
  get("yes").click();
  await tick();
  assert.deepEqual(view.delays(), []);
});

test("silent check shows both dots, restores them after restart and clears after updating", async () => {
  const storage = new Map();
  const first = updateView(storage);
  const h = await appHarness([], scovilStatus, undefined, undefined, () => "0.1.0", first);
  assert.deepEqual(first.delays(), [3000]);
  await first.fire(); // Core may have new tools at the same Manager version.
  const checkDots = (h, expected) => {
    const get = id => h.document.getElementById("scovil-" + id);
    assert.equal(get("toggle").classList.contains("has-update"), expected);
    assert.equal(get("update").classList.contains("available"), expected);
  };
  checkDots(h, true);
  assert.equal(h.document.getElementById("scovil-options").hidden, true);
  assert.equal(h.document.getElementById("scovil-update").classList.contains("engaged"), false);
  assert.equal(h.nativeCalls.filter(c => c.command === "scovil_update").length, 0);
  const next = updateView(storage);
  const restarted = await appHarness([], scovilStatus, undefined, undefined, cmd => {
    assert.equal(cmd, "scovil_update");
    return scovilStatus;
  }, next);
  assert.ok(next.delays()[0] > 5 * 60 * 60 * 1000);
  checkDots(restarted, true);
  const btn = restarted.document.getElementById("scovil-update");
  assert.equal(btn.attributes["aria-label"], "Update Scovil");
  btn.click();
  await tick();
  assert.equal(restarted.nativeCalls.filter(c => c.command === "scovil_update").length, 1);
  checkDots(restarted, false);
  const third = await appHarness([], scovilStatus, undefined, undefined, undefined, updateView(storage));
  checkDots(third, false);
});

test("network failures stay silent and keep the last known offer until a fresh check", async () => {
  const view = updateView();
  const results = ["0.2.0", Error("Offline"), null];
  const h = await appHarness([], air, undefined, undefined, () => {
    const value = results.shift();
    if (value instanceof Error) throw value;
    return value;
  }, view);
  const get = id => h.document.getElementById("scovil-" + id);
  await view.fire();
  await view.fire();
  assert.ok(get("note").hidden && get("toggle").classList.contains("has-update"));
  assert.ok(!get("update").disabled && !get("update").classList.contains("checking"));
  await view.fire();
  assert.equal(get("toggle").classList.contains("has-update"), false);
  assert.equal(get("update").classList.contains("available"), false);
});

test("late automatic results cannot mark a replacement edition, and manual checks share an active request", async () => {
  const view = updateView();
  let finish;
  const h = await appHarness([], air, undefined, undefined, () => new Promise(resolve => { finish = resolve; }), view);
  const get = id => h.document.getElementById("scovil-" + id);
  const pending = view.fire();
  assert.equal(get("core").disabled, false);
  get("core").click();
  await tick();
  finish("0.2.0");
  await pending;
  assert.equal(get("toggle").classList.contains("has-update"), false);
  assert.deepEqual(view.delays(), [3000]);
  const current = view.fire();
  get("update").click();
  assert.equal(get("update-label").textContent, "Checking");
  assert.equal(h.nativeCalls.filter(c => c.command === "scovil_check_update").length, 2);
  finish("0.3.0");
  await current;
  await tick();
  assert.ok(get("toggle").classList.contains("has-update"));
  assert.equal(get("update-label").textContent, "Update Scovil");
});

test("update check, offer, install and real progress stay expanded until completion", async () => {
  let finish;
  const h = await appHarness([], air, undefined, undefined, () => new Promise(resolve => { finish = resolve; }));
  const get = id => h.document.getElementById("scovil-" + id);
  const action = get("update");
  get("toggle").click();
  await tick();
  assert.equal(get("update-label").textContent, "Check for Scovil Updates");
  assert.equal(action.hidden, false);
  action.click();
  assert.equal(get("update-label").textContent, "Checking");
  assert.ok(action.classList.contains("engaged") && action.classList.contains("checking"));
  assert.ok(action.disabled && get("core").disabled && get("uninstall").disabled);
  action.click();
  assert.equal(h.nativeCalls.filter(c => c.command === "scovil_check_update").length, 1);
  finish("0.2.0");
  await tick();
  assert.equal(get("update-label").textContent, "Update Scovil");
  assert.ok(action.classList.contains("engaged") && !action.disabled);
  action.click();
  await tick();
  const last = h.nativeCalls.at(-1);
  assert.equal(last.command, "scovil_update");
  assert.deepEqual(last.body, { version: "0.2.0" });
  assert.equal(get("update-label").textContent, "Installing Update...");
  assert.ok(!get("progress").hidden && !get("editions").hidden);
  assert.equal(get("amount").textContent, "Installing Scovil v0.2.0");
  const report = version => h.shortcuts.get("scovil-update-progress")({ payload: { version, percent: 61 } });
  report("0.1.0");
  assert.equal(get("bar").value, 0);
  report("0.2.0");
  assert.equal(get("bar").value, 61);
  finish({ ...air, version: "0.2.0" });
  await tick();
  assert.ok(get("progress").hidden && !get("core").disabled);
  assert.match(get("status").textContent, /Ready · v0.2.0/);
  assert.equal(get("update-label").textContent, "Scovil updated");
});

test("Core can recover from check and download failures, and reports no update", async () => {
  const results = [Error("Offline"), "0.1.0", Error("Bad checksum"), null];
  const h = await appHarness([], scovilStatus, undefined, undefined, async () => {
    const result = results.shift();
    if (result instanceof Error) throw result;
    return result;
  });
  const get = id => h.document.getElementById("scovil-" + id);
  const click = async () => { get("update").click(); await tick(); };
  get("toggle").click();
  await tick();
  await click();
  assert.match(get("note").textContent, /Offline/);
  await click();
  assert.equal(get("update-label").textContent, "Update Scovil");
  await click();
  assert.match(get("note").textContent, /Bad checksum/);
  assert.ok(get("progress").hidden && !get("air").disabled && !get("update").disabled);
  assert.equal(get("heading").children.at(-1).textContent, "Core");
  await click();
  assert.equal(get("update-label").textContent, "Up to date");
  assert.ok(get("note").hidden);
});

test("Air expands local and cloud operations without changing packages and retains expansion during downloads", async () => {
  const local = new Set(inventory.installed);
  let finish;
  const h = await appHarness([], air, undefined, async (_, body) => {
    if (body?.install) {
      await new Promise(resolve => { finish = resolve; });
      local.add(body.id);
    } else if (body) local.delete(body.id);
    return { ...inventory, installed: [...local] };
  });
  const get = id => h.document.getElementById("scovil-" + id);
  const rows = name => get("groups").querySelectorAll(".scovil-" + name);
  get("toggle").click();
  await tick();
  assert.equal(get("cloud-count").textContent, "2 in cloud");
  get("counts").click();
  const [images, pdf] = rows("disclosure");
  assert.equal(images.attributes["aria-expanded"], "false");
  assert.match(images.querySelector(".scovil-tip").textContent, /compress/);
  assert.equal(rows("operation-list")[0].hidden, true);
  images.click();
  pdf.click();
  assert.equal(images.attributes["aria-expanded"], "true");
  assert.equal(rows("operation-list")[0].textContent, "image.resize, image.crop");
  assert.ok(!rows("operation-list")[0].hidden && !rows("operation-list")[1].hidden);
  images.click();
  assert.equal(rows("operation-list")[0].hidden, true);
  assert.ok(!h.nativeCalls.some(c => c.command === "scovil_change_tool"));
  rows("download")[0].click();
  await tick();
  const progress = id => h.shortcuts.get("scovil-tool-progress")({ payload: { id, downloaded: 7, total: 10 } });
  progress("media");
  assert.equal(rows("download")[0].style["--progress"], "0%");
  progress("pdf");
  assert.equal(rows("download")[0].style["--progress"], "70%");
  assert.ok(get("core").disabled && get("uninstall").disabled);
  finish();
  await tick();
  assert.equal(rows("remove").length, 2);
  assert.equal(rows("operation-list")[1].hidden, false);
  rows("remove")[0].click();
  await tick();
  assert.equal(rows("disclosure")[0].value, "pdf");
  assert.equal(rows("operation-list")[0].hidden, false);
  assert.deepEqual(h.nativeCalls.filter(c => c.command === "scovil_change_tool").map(c => c.body),
    [{ id: "pdf", install: true }, { id: "images", install: false }]);
});

test("individual downloads can be retried after failure", async () => {
  let fail = true;
  const h = await appHarness([], air, undefined, async (_, body) => {
    if (body && fail) throw Error("Download failed");
    return { ...inventory, installed: body ? [body.id] : [] };
  });
  const get = id => h.document.getElementById("scovil-" + id);
  get("toggle").click();
  await tick();
  get("counts").click();
  get("groups").querySelector(".scovil-download").click();
  await tick();
  assert.match(get("note").textContent, /Download failed/);
  fail = false;
  get("groups").querySelector(".scovil-download").click();
  await tick();
  assert.equal(get("device-count").textContent, "1 tool on device");
  assert.equal(get("note").hidden, true);
});
function plannerReply(action, script = "", message = "") {
  return { ok: true, body: {}, json: async () => ({ choices: [{
    finish_reason: "stop", message: { content: JSON.stringify({ action, script, message }) },
  }] }) };
}

for (const chat of [false, true]) {
  test(`Scovil merge in ${chat ? "chat" : "single-shot"} mode sends only metadata and saves verified results`, async () => {
    const files = [new File(["secret A"], "FIRST.PDF"), new File(["secret B"], "second.pdf")];
    const h = await appHarness(files, scovilStatus);
    if (chat) h.app.enterChatMode();
    const script = 'await scovil.pdf.merge({"inputs":["file1.pdf","file2.pdf"],"output":"merged.pdf"});';
    h.respond(() => plannerReply("run", script));
    await h.app.askGroq("Merge these PDFs");
    assert.equal(h.requests.length, 1);
    const req = h.requests[0];
    assert.match(req.messages[0].content, /pdf\.merge\(inputs,output\)/);
    assert.equal(req.response_format.json_schema.strict, true);
    assert.equal(req.stream, false);
    assert.doesNotMatch(JSON.stringify(req), /secret [AB]/);
    const inputs = JSON.parse(req.messages[1].content).attachments;
    assert.deepEqual(inputs.map(f => f.alias), ["file1.pdf", "file2.pdf"]);
    const body = h.nativeCalls.find(c => c.command === "scovil_run").body;
    const [header, data] = new TextDecoder().decode(body).split("\n");
    assert.equal(JSON.parse(header).script, script);
    assert.equal(data, "secret Asecret B");
    const answer = chat ? h.app.history().at(-1).content : h.app.answer();
    assert.match(answer, /Downloads/);
    assert.match(answer, /merged \(1\)\.pdf/);
    assert.equal(h.app.lastMessage().localFiles, undefined);
    assert.doesNotMatch(JSON.stringify(h.app.history()), /secret [AB]/);
  });
}

test("Scovil defers normal document questions to Pebble and never runs code from attachments", async () => {
  const h = await appHarness([new File(["private document content"], "notes.txt")], scovilStatus);
  h.respond(() => plannerReply("chat", "await scovil.fs.delete({});"));
  await h.app.askGroq("What do my notes say?");
  assert.equal(h.requests.length, 2);
  assert.doesNotMatch(JSON.stringify(h.requests[0]), /private document content/);
  assert.match(h.requests[1].messages[1].content, /private document content/);
  assert.match(h.requests[1].messages[0].content, /scovil\.image\.compress/);
  assert.ok(!h.nativeCalls.some(c => c.command === "scovil_run"));
});

test("attachment-only summaries still go straight to the document reader with Scovil installed", async () => {
  const h = await appHarness([new File(["meeting notes"], "notes.txt")], scovilStatus);
  await h.app.askGroq("");
  assert.equal(h.requests.length, 1);
  assert.match(h.requests[0].messages[1].content, /Please summarize the attached files/);
  assert.match(h.requests[0].messages[1].content, /meeting notes/);
  assert.ok(!h.nativeCalls.some(c => c.command === "scovil_run"));
});

test("an unclear file task can be corrected without reattaching or claiming success", async () => {
  const h = await appHarness([new File(["photo"], "image.png")], scovilStatus);
  h.respond(() => plannerReply("clarify", "", "Which size?"));
  await h.app.askGroq("Change the size");
  assert.equal(h.app.answer(), "");
  assert.equal(h.document.getElementById("output").querySelector(".pebble-error").textContent, "Which size?");
  assert.ok(!h.nativeCalls.some(c => c.command === "scovil_run"));
  h.respond(() => plannerReply("run", 'await scovil.image.resize({"input":"file1.png","width":100,"output":"small.png"});'));
  await h.app.askGroq("Resize to 100 pixels wide");
  assert.ok(h.nativeCalls.some(c => c.command === "scovil_run"));
});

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
