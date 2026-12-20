import test from "node:test";
import assert from "node:assert/strict";
import { CommandHistory, createAssessmentCache, getPanelGeometry, isCompleteCodeFence, parseAssessment, validateCommand } from "../src/terminal-core.js";
import { sanitizeResponseHtml } from "../src/safe-html.js";
import { createTerminal } from "../src/terminal.js";

const tick = () => new Promise(resolve => setImmediate(resolve));

class Element {
  constructor() {
    this.children = [];
    this.events = new Map();
    this.value = "";
    this.style = {};
    this.className = "";
    this.attributes = {};
    this.scrollHeight = 300;
    this.scrollTop = 300;
    this.clientHeight = 300;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.open = false;
    this.returnValue = "";
    const classes = new Set();
    this.classList = {
      add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name),
      toggle: (name, enabled = !classes.has(name)) => enabled ? classes.add(name) : classes.delete(name),
    };
  }
  get textContent() { return (this.text || "") + this.children.map(child => child.textContent).join(""); }
  set textContent(text) { this.text = text; this.children = []; }
  set innerHTML(html) { this.html = html; this.children = []; this.text = ""; }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(name, callback) {
    const callbacks = this.events.get(name) || [];
    callbacks.push(callback);
    this.events.set(name, callbacks);
  }
  emit(name, fields = {}) {
    const event = { preventDefault() {}, stopPropagation() {}, ...fields };
    for (const callback of this.events.get(name) || []) callback(event);
  }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  append(...children) { children.forEach(child => this.appendChild(child)); }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); }
  focus() {}
  showModal() { this.open = true; this.showCount = (this.showCount || 0) + 1; }
  close(value = "") { this.open = false; this.returnValue = value; this.emit("close"); }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
}

function harness(assess = async () => ({ purpose: "Prints a greeting.", risk: "safe" }), customInvoke) {
  const elements = new Map();
  const events = new Map();
  const calls = [];
  const copied = [];
  let assessments = 0;
  let layouts = 0;
  const element = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  globalThis.document = {
    getElementById: element,
    createElement: () => new Element(),
    createTextNode: text => { const node = new Element(); node.textContent = text; return node; },
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    clipboard: { writeText: async text => { copied.push(text); } },
  } });
  const terminal = createTerminal({
    invoke: async (command, args) => {
      calls.push({ command, args });
      return customInvoke?.(command, args);
    },
    listen: async (name, callback) => { events.set(name, callback); return () => events.delete(name); },
    assess: async (...args) => { assessments++; return assess(...args); },
    onLayoutChange: () => { layouts++; },
  });
  return { terminal, calls, copied, element, assessments: () => assessments, layouts: () => layouts,
    event: (name, payload) => events.get(`pebble:terminal-${name}`)?.({ payload }) };
}

function submit(h) { h.element("terminal-form").emit("submit"); }
function confirmExecution(h, value = "execute") {
  const input = h.element("terminal-confirm-input");
  input.value = value;
  input.emit("input");
  h.element("terminal-confirm-form").emit("submit");
}

test("command history restores the draft and bounds previous/next navigation", () => {
  const history = new CommandHistory(2);
  assert.equal(history.previous("draft"), "draft");
  history.record("Get-Date");
  history.record("Get-Location");
  history.record("Get-Location");
  assert.equal(history.previous("unfinished"), "Get-Location");
  assert.equal(history.previous("ignored"), "Get-Date");
  assert.equal(history.previous("ignored"), "Get-Date");
  assert.equal(history.next(), "Get-Location");
  assert.equal(history.next(), "unfinished");
  history.record("Get-Process");
  assert.deepEqual(history.commands, ["Get-Location", "Get-Process"]);
});

test("assessment cache deduplicates in-flight requests, expires old entries and retries failures", async () => {
  let count = 0;
  const cache = createAssessmentCache(async command => {
    count++;
    if (command === "fail") throw new Error("offline");
    return { purpose: command, risk: "safe" };
  }, 2);
  await Promise.all([cache.get(" Get-Date\r\n"), cache.get("Get-Date")]);
  await cache.get("Get-Date", "ps1");
  assert.equal(count, 1);
  await cache.get("Get-Location");
  await cache.get("Get-Process");
  await cache.get("Get-Date");
  assert.equal(count, 4);
  await assert.rejects(cache.get("fail"), /offline/);
  await assert.rejects(cache.get("fail"), /offline/);
  assert.equal(count, 6);
});

test("execution actions require a complete matching code fence", () => {
  assert.equal(isCompleteCodeFence("```powershell\nGet-Date\n```\n"), true);
  assert.equal(isCompleteCodeFence("~~~~pwsh\nGet-Date\n~~~~~\n"), true);
  assert.equal(isCompleteCodeFence("````powershell\nGet-Date\n```\n"), false);
  assert.equal(isCompleteCodeFence("```powershell\nGet-Date\n~~~\n"), false);
  assert.equal(isCompleteCodeFence("```powershell\nGet-Date"), false);
  assert.equal(isCompleteCodeFence("    Get-Date\n"), false);
});

test("assessments preserve the AI's purpose and risk tag and reject malformed output", () => {
  const safe = JSON.stringify({ purpose: "Inspects files.", risk: "safe" });
  assert.deepEqual(parseAssessment(safe), { purpose: "Inspects files.", risk: "safe" });
  for (const risk of ["safe", "check", "danger"]) {
    assert.deepEqual(parseAssessment(JSON.stringify({ purpose: "  AI summary.  ", risk })), { purpose: "AI summary.", risk });
  }
  assert.equal(parseAssessment("```json\n" + safe + "\n```").purpose, "Inspects files.");
  for (const invalid of ["null", "{}", '{"purpose":"?","risk":"maybe"}', '{"purpose":" ","risk":"safe"}', '{"purpose":"?","risk":["safe"]}']) {
    assert.throws(() => parseAssessment(invalid));
  }
  assert.throws(() => validateCommand(" "));
  assert.throws(() => validateCommand("bad\0command"));
  assert.throws(() => validateCommand("世".repeat(23000)));
});

test("two equal panels stay centered and fit small and secondary monitors", () => {
  const wide = getPanelGeometry(680, 1920, true);
  assert.deepEqual(wide, { columnWidth: 560, windowWidth: 1132, x: 394 });
  const small = getPanelGeometry(120, 800, true);
  assert.equal(small.columnWidth * 2 + 12, small.windowWidth);
  assert.ok(small.x >= 0 && small.x + small.windowWidth <= 800);
  assert.equal(getPanelGeometry(2600, 1920, true).x, 2314);
  assert.deepEqual(getPanelGeometry(680, 1920, false), { columnWidth: 560, windowWidth: 560, x: 680 });
});

test("response HTML falls back to escaped text and strips native-action markup through the sanitizer", () => {
  assert.equal(sanitizeResponseHtml('<img onerror="run()">', null), '&lt;img onerror="run()"&gt;');
  let settings;
  const purifier = { sanitize: (_html, options) => { settings = options; return "safe"; } };
  assert.equal(sanitizeResponseHtml('<button onclick="run()">Run</button>', purifier), "safe");
  assert.ok(settings.FORBID_TAGS.includes("button") && settings.FORBID_TAGS.includes("script"));
  assert.equal(settings.ALLOW_DATA_ATTR, false);
});

test("staging a code block reviews and caches its purpose without executing it", async () => {
  const h = harness();
  await h.terminal.stage("Write-Output 'hello'", "powershell");
  assert.equal(h.terminal.isOpen, true);
  assert.equal(h.element("terminal-purpose").textContent, "Prints a greeting.");
  assert.equal(h.element("terminal-risk").textContent, "Safe");
  assert.equal(h.element("terminal-run").disabled, false);
  assert.equal(h.calls.length, 0);
  await h.terminal.stage("Write-Output 'hello'", "powershell");
  assert.equal(h.assessments(), 1);
  await h.terminal.close();
});

test("Open terminal works without a code block and does not request an explanation or execute", async () => {
  const h = harness();
  h.terminal.open();
  assert.equal(h.terminal.isOpen, true);
  assert.equal(h.element("terminal-panel").hidden, false);
  assert.equal(h.element("terminal-command").value, "");
  assert.equal(h.assessments(), 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.element("terminal-run").disabled, true);
  await h.terminal.close();
});

test("Caution commands require execute each time; Cancel preserves the command and starts nothing", async () => {
  const h = harness(async () => ({ purpose: "Deletes the selected example file.", risk: "danger" }));
  const command = "Remove-Item example.txt";
  await h.terminal.stage(command);
  const input = h.element("terminal-command");
  const dialog = h.element("terminal-confirm-dialog");
  input.emit("keydown", { key: "Enter" });
  input.emit("keydown", { key: "Enter", repeat: true });
  assert.equal(dialog.open, true);
  assert.equal(dialog.showCount, 1);
  assert.equal(h.terminal.isConfirming, true);
  assert.equal(h.element("terminal-risk").textContent, "⚠ Caution");
  assert.equal(h.element("terminal-confirm-input").value, "");
  assert.equal(h.element("terminal-confirm-execute").disabled, true);
  assert.equal(h.element("terminal-confirm-command").textContent, command);
  assert.equal(h.element("terminal-confirm-purpose").textContent, "Deletes the selected example file.");
  assert.equal(h.calls.length, 0);
  assert.equal(h.element("terminal-transcript").children.length, 0);
  h.element("terminal-confirm-cancel").emit("click");
  await tick();
  assert.equal(input.value, command);
  assert.equal(h.calls.length, 0);
  input.emit("keydown", { key: "Enter" });
  confirmExecution(h);
  await tick();
  const run = h.calls.find(call => call.command === "run_powershell");
  assert.equal(run.args.command, command);
  h.event("finished", { id: run.args.id, exit_code: 0, reason: "completed" });
  await h.terminal.stage(command);
  submit(h);
  assert.equal(dialog.open, true);
  assert.equal(dialog.showCount, 3);
  assert.equal(h.element("terminal-confirm-input").value, "");
  assert.equal(h.element("terminal-confirm-execute").disabled, true);
  assert.equal(h.assessments(), 1);
  assert.equal(h.calls.filter(call => call.command === "run_powershell").length, 1);
  dialog.close("cancel");
  await tick();
  await h.terminal.close();
});

test("Caution execution rejects missing or mistyped confirmation and duplicate submission", async () => {
  const h = harness(async () => ({ purpose: "Test command.", risk: "danger" }));
  await h.terminal.stage("Write-Output 'test'");
  submit(h);
  const dialog = h.element("terminal-confirm-dialog");
  for (const value of ["", "yes", "Execute", " execute", "execute "]) {
    confirmExecution(h, value);
    assert.equal(dialog.open, true);
    assert.equal(h.element("terminal-confirm-execute").disabled, true);
    assert.equal(h.calls.length, 0);
  }
  dialog.close("confirm");
  await tick();
  assert.equal(h.calls.length, 0);
  submit(h);
  const confirmation = h.element("terminal-confirm-input");
  confirmation.value = "execute";
  confirmation.emit("input");
  assert.equal(h.element("terminal-confirm-execute").disabled, false);
  h.element("terminal-confirm-form").emit("submit");
  h.element("terminal-confirm-form").emit("submit");
  await tick();
  assert.equal(dialog.open, false);
  assert.equal(h.calls.filter(call => call.command === "run_powershell").length, 1);
  await h.terminal.close();
});

test("Escape cancels the high-risk dialog while keeping the terminal open", async () => {
  const h = harness(async () => ({ purpose: "High-risk test.", risk: "danger" }));
  await h.terminal.stage("Write-Output 'test'");
  submit(h);
  const dialog = h.element("terminal-confirm-dialog");
  let stopped = false;
  dialog.emit("keydown", { key: "Escape", stopPropagation() { stopped = true; } });
  dialog.emit("cancel");
  await tick();
  assert.equal(stopped, true);
  assert.equal(dialog.open, false);
  assert.equal(h.terminal.isOpen, true);
  assert.equal(h.terminal.isConfirming, false);
  assert.equal(h.calls.length, 0);
  assert.equal(h.element("terminal-command").value, "Write-Output 'test'");
  await h.terminal.close();
});

test("closing the terminal or changing the command cancels pending approval", async () => {
  const h = harness(async () => ({ purpose: "High-risk test.", risk: "danger" }));
  await h.terminal.stage("Write-Output 'first'");
  submit(h);
  h.element("terminal-command").value = "Write-Output 'different'";
  confirmExecution(h);
  await tick();
  assert.equal(h.calls.length, 0);
  await h.terminal.stage("Write-Output 'first'");
  submit(h);
  await h.terminal.close();
  await tick();
  assert.equal(h.element("terminal-confirm-dialog").open, false);
  assert.equal(h.calls.filter(call => call.command === "run_powershell").length, 0);
});

test("review-level commands do not require the high-risk dialog", async () => {
  const h = harness(async () => ({ purpose: "Changes directory.", risk: "check" }));
  await h.terminal.stage("Set-Location .");
  submit(h);
  await tick();
  assert.equal(h.element("terminal-confirm-dialog").open, false);
  assert.equal(h.calls.filter(call => call.command === "run_powershell").length, 1);
  await h.terminal.close();
});

test("Enter clears an accepted command and Up Arrow recalls it from history", async () => {
  const h = harness();
  await h.terminal.stage("Get-Date");
  const input = h.element("terminal-command");
  input.emit("keydown", { key: "Enter" });
  await tick();
  const run = h.calls.find(call => call.command === "run_powershell");
  assert.equal(input.value, "");
  assert.equal(h.element("terminal-run").disabled, true);
  h.event("finished", { id: run.args.id, exit_code: 0, reason: "completed" });
  input.emit("keydown", { key: "ArrowUp" });
  await tick();
  assert.equal(input.value, "Get-Date");
  await h.terminal.close();
});

test("a launch failure keeps the command available to edit and retry", async () => {
  const h = harness(undefined, async name => {
    if (name === "run_powershell") throw new Error("Launch failed");
  });
  await h.terminal.stage("Get-Date");
  submit(h);
  await tick();
  assert.equal(h.element("terminal-command").value, "Get-Date");
  assert.equal(h.element("terminal-run").disabled, false);
  await h.terminal.close();
});

test("a delayed launch acknowledgement cannot erase a newer draft", async () => {
  let accepted;
  const h = harness(undefined, async name => {
    if (name === "run_powershell") await new Promise(resolve => { accepted = resolve; });
  });
  await h.terminal.stage("Get-Date");
  submit(h);
  await tick();
  const run = h.calls.find(call => call.command === "run_powershell");
  h.event("finished", { id: run.args.id, exit_code: 0, reason: "completed" });
  const input = h.element("terminal-command");
  input.value = "next unfinished command";
  input.emit("input");
  accepted();
  await tick();
  assert.equal(input.value, "next unfinished command");
  await h.terminal.close();
});

test("commands stream plain-text output, copy it, preserve history and select prior blocks", async () => {
  const h = harness();
  await h.terminal.stage("Write-Output 'hello'");
  submit(h);
  submit(h); // Double submit must not start another native process.
  await tick();
  const runs = h.calls.filter(call => call.command === "run_powershell");
  assert.equal(runs.length, 1);
  const { id, command } = runs[0].args;
  assert.equal(command, "Write-Output 'hello'");
  assert.equal(h.element("terminal-command").readOnly, true);
  h.event("output", { id: "unknown", text: "ignored" });
  h.event("output", { id, text: "<script>literal output</script>\n" });
  h.event("output", { id, text: "second line\n" });
  const card = h.element("terminal-transcript").children[0];
  assert.equal(card.classList.contains("selected"), true);
  assert.equal(card.children[0].attributes["aria-pressed"], "true");
  const copyButton = card.children[1].children[1];
  const output = card.children[2];
  assert.equal(output.textContent, "<script>literal output</script>\nsecond line\n");
  copyButton.emit("click");
  await tick();
  assert.equal(h.copied[0], output.textContent);
  h.event("finished", { id, exit_code: 0, cwd: "C:\\Users\\Example", reason: "completed" });
  assert.equal(card.children[1].children[0].textContent, "Exit 0");
  assert.equal(h.element("terminal-command").readOnly, false);
  h.element("terminal-command").value = "unfinished";
  h.element("terminal-command").setSelectionRange(0, 0);
  h.element("terminal-command").emit("keydown", { key: "ArrowUp" });
  await tick();
  assert.equal(h.element("terminal-command").value, command);
  h.element("terminal-command").emit("keydown", { key: "ArrowDown" });
  await tick();
  assert.equal(h.element("terminal-command").value, "unfinished");
  card.children[0].emit("click");
  await tick();
  assert.equal(h.element("terminal-command").value, command);
  assert.equal(h.assessments(), 2); // The original command and the unfinished draft.
  await h.terminal.close();
  assert.ok(h.calls.some(call => call.command === "stop_powershell"));
});

test("selecting an earlier command moves the selected highlight to that block", async () => {
  const h = harness();
  for (const command of ["Get-Date", "Get-Location"]) {
    await h.terminal.stage(command);
    submit(h);
    await tick();
    const { id } = h.calls.filter(call => call.command === "run_powershell").at(-1).args;
    h.event("finished", { id, exit_code: 0, reason: "completed" });
  }
  const [first, second] = h.element("terminal-transcript").children;
  assert.equal(first.classList.contains("selected"), false);
  assert.equal(second.classList.contains("selected"), true);
  first.children[0].emit("click");
  await tick();
  assert.equal(first.classList.contains("selected"), true);
  assert.equal(second.classList.contains("selected"), false);
  assert.equal(first.children[0].attributes["aria-pressed"], "true");
  assert.equal(second.children[0].attributes["aria-pressed"], "false");
  await h.terminal.close();
});

test("a stale command review cannot overwrite a newly selected command", async () => {
  const pending = new Map();
  const h = harness(command => new Promise(resolve => pending.set(command, resolve)));
  const first = h.terminal.stage("first");
  await tick();
  const second = h.terminal.stage("second");
  await tick();
  pending.get("second")({ purpose: "Second purpose", risk: "check" });
  await second;
  pending.get("first")({ purpose: "First purpose", risk: "safe" });
  await first;
  assert.equal(h.element("terminal-purpose").textContent, "Second purpose");
  assert.equal(h.element("terminal-risk").textContent, "Check before execution");
  await h.terminal.close();
});

test("failed explanations show the highest risk and can be explicitly reviewed again", async () => {
  const h = harness(async () => { throw new Error("offline"); });
  await h.terminal.stage("Get-Date");
  assert.equal(h.element("terminal-risk").textContent, "⚠ Caution");
  assert.match(h.element("terminal-purpose").textContent, /offline/);
  assert.equal(h.calls.length, 0);
  h.element("terminal-review-again").emit("click");
  await tick();
  assert.equal(h.assessments(), 2);
  await h.terminal.close();
});

test("closing the terminal stops an active command and ignores subsequent output", async () => {
  const h = harness();
  await h.terminal.stage("Get-Date");
  submit(h);
  await tick();
  const { id } = h.calls.find(call => call.command === "run_powershell").args;
  await h.terminal.close();
  assert.equal(h.terminal.isOpen, false);
  assert.equal(h.element("terminal-panel").hidden, true);
  const card = h.element("terminal-transcript").children[0];
  assert.equal(card.children[1].children[0].textContent, "Stopped");
  h.event("output", { id, text: "late output" });
  assert.equal(card.children[2].textContent, "Command stopped.");
});
