import { COPY_ICONS_HTML, copyToClipboard } from "./clipboard.js";
import { CommandHistory, createAssessmentCache, normalizeCommand, RISK_LABELS, validateCommand } from "./terminal-core.js";

export const POWERSHELL_ICON_HTML =
  '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
  '<path d="M6 4h15l-3 16H3L6 4Z" fill="currentColor" fill-opacity=".12" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>' +
  '<path d="m8.2 8 4 3.3-5.3 3.5M13.3 15h3.8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export function createTerminal({ invoke, listen, assess, onLayoutChange }) {
  const element = id => document.getElementById(id);
  const panel = element("terminal-panel");
  const purpose = element("terminal-purpose");
  const risk = element("terminal-risk");
  const input = element("terminal-command");
  const runButton = element("terminal-run");
  const stopButton = element("terminal-stop");
  const reviewButton = element("terminal-review-again");
  const transcript = element("terminal-transcript");
  const sessionLabel = element("terminal-session-status");
  const cwdLabel = element("terminal-cwd");
  const confirmDialog = element("terminal-confirm-dialog");
  const confirmCommand = element("terminal-confirm-command");
  const confirmPurpose = element("terminal-confirm-purpose");
  const confirmInput = element("terminal-confirm-input");
  const confirmExecute = element("terminal-confirm-execute");
  const history = new CommandHistory();
  const assessments = createAssessmentCache(assess);
  const runs = new Map();
  let opened = false;
  let runningId = null;
  let hasSession = false;
  let language = "powershell";
  let currentAssessment = null;
  let reviewSequence = 0;
  let reviewTimer;
  let pendingRun = null;
  let closing = Promise.resolve();
  let connectionError = null;
  let pendingConfirmation = null;
  let inputRevision = 0;

  function updateControls() {
    runButton.disabled = !!runningId || !!pendingRun || !!pendingConfirmation || !currentAssessment || currentAssessment.command !== normalizeCommand(input.value);
    stopButton.disabled = !runningId || !!pendingConfirmation;
    reviewButton.disabled = !!runningId || !!pendingConfirmation || !input.value.trim();
    input.readOnly = !!runningId || !!pendingConfirmation;
    sessionLabel.textContent = runningId ? "Running" : pendingConfirmation ? "Awaiting confirmation" : "Ready";
    sessionLabel.classList.toggle("running", !!runningId);
  }

  async function review(force = false) {
    clearTimeout(reviewTimer);
    const sequence = ++reviewSequence;
    currentAssessment = null;
    let command;
    try {
      command = validateCommand(input.value);
    } catch (error) {
      purpose.textContent = error.message;
      risk.textContent = "Not reviewed";
      risk.className = "terminal-risk pending";
      updateControls();
      return;
    }
    purpose.textContent = "Understanding this command…";
    risk.textContent = "Reviewing…";
    risk.className = "terminal-risk pending";
    updateControls();
    try {
      if (force) assessments.delete(command, language);
      const assessment = await assessments.get(command, language);
      if (sequence !== reviewSequence || !opened) return;
      currentAssessment = { ...assessment, command };
      purpose.textContent = assessment.purpose;
      risk.textContent = RISK_LABELS[assessment.risk];
      risk.className = `terminal-risk ${assessment.risk}`;
    } catch (error) {
      if (sequence !== reviewSequence || !opened) return;
      // The user can still explicitly run a command if the AI is offline;
      // never label an unavailable assessment as safe or cache it as one.
      currentAssessment = { command, risk: "danger", purpose: "AI assessment unavailable." };
      purpose.textContent = `${error?.message || "Could not explain this command."} Review the PowerShell command yourself before running it.`;
      risk.textContent = RISK_LABELS.danger;
      risk.className = "terminal-risk danger";
    }
    updateControls();
  }

  function selectRun(id) {
    for (const [runId, run] of runs) {
      run.card.classList.toggle("selected", runId === id);
      run.commandBlock.setAttribute("aria-pressed", String(runId === id));
    }
  }

  function openPanel() {
    if (pendingConfirmation) return;
    const changed = !opened;
    opened = true;
    panel.hidden = false;
    updateControls();
    if (changed) onLayoutChange();
    input.focus({ preventScroll: true });
  }

  function open() {
    openPanel();
    if (pendingConfirmation || runningId) return;
    if (!input.value.trim()) {
      currentAssessment = null;
      purpose.textContent = "Enter a PowerShell command or select a code block.";
      risk.textContent = "Not reviewed";
      risk.className = "terminal-risk pending";
      updateControls();
    } else if (currentAssessment?.command !== normalizeCommand(input.value)) {
      void review();
    }
  }

  async function stage(command, sourceLanguage = "powershell", selectedId = null) {
    if (pendingConfirmation) return;
    if (runningId) {
      sessionLabel.textContent = "Stop the running command first";
      return;
    }
    language = sourceLanguage || "powershell";
    input.value = normalizeCommand(command);
    inputRevision++;
    history.reset();
    selectRun(selectedId);
    openPanel();
    input.setSelectionRange?.(input.value.length, input.value.length);
    await review();
  }

  function addRun(id, command, sourceLanguage) {
    const card = document.createElement("article");
    card.className = "terminal-run-card selected";
    const commandBlock = document.createElement("button");
    commandBlock.type = "button";
    commandBlock.className = "terminal-command-block";
    commandBlock.textContent = command;
    commandBlock.title = "Select this command";
    commandBlock.addEventListener("click", () => { void stage(command, sourceLanguage, id); });
    const toolbar = document.createElement("div");
    toolbar.className = "terminal-output-toolbar";
    const status = document.createElement("span");
    status.textContent = "Running…";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "panel-action-btn copy-btn";
    copy.innerHTML = COPY_ICONS_HTML;
    copy.title = "Copy output";
    copy.setAttribute("aria-label", "Copy output");
    copy.disabled = true;
    const output = document.createElement("pre");
    output.className = "terminal-output";
    output.tabIndex = 0;
    output.textContent = "Waiting for PowerShell…";
    const run = { id, command, card, commandBlock, output, status, copy, text: "", finished: false };
    copy.addEventListener("click", () => { void copyToClipboard(run.text, copy); });
    toolbar.append(status, copy);
    card.append(commandBlock, toolbar, output);
    transcript.appendChild(card);
    runs.set(id, run);
    selectRun(id);
    while (runs.size > 30) {
      const oldest = runs.keys().next().value;
      runs.get(oldest).card.remove();
      runs.delete(oldest);
    }
    transcript.scrollTop = transcript.scrollHeight;
    return run;
  }

  function appendOutput({ id, text }) {
    const run = runs.get(id);
    if (!run || run.finished || typeof text !== "string") return;
    const follow = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 70;
    if (!run.text) run.output.textContent = "";
    // Native output is always plain text. It cannot create UI or run scripts.
    run.output.appendChild(document.createTextNode(text));
    run.text += text;
    run.copy.disabled = !run.text;
    if (follow) transcript.scrollTop = transcript.scrollHeight;
  }

  function finishRun({ id, exit_code, cwd, reason }) {
    const run = runs.get(id);
    if (!run || run.finished) return;
    run.finished = true;
    run.status.textContent = reason === "stopped" ? "Stopped" : reason === "session-ended"
      ? "PowerShell session ended" : `Exit ${exit_code}`;
    run.card.classList.toggle("failed", exit_code !== 0);
    if (!run.text) run.output.textContent = reason === "stopped" ? "Command stopped." : "(No output)";
    if (cwd) {
      cwdLabel.textContent = cwd;
      cwdLabel.title = cwd;
    }
    if (runningId === id) runningId = null;
    updateControls();
    if (opened) input.focus();
  }

  const ready = Promise.all([
    listen("pebble:terminal-output", event => appendOutput(event.payload)),
    listen("pebble:terminal-finished", event => finishRun(event.payload)),
  ]).catch(error => { connectionError = error; });

  function confirmHighRisk(command, assessment) {
    confirmCommand.textContent = command;
    confirmPurpose.textContent = assessment.purpose;
    confirmDialog.returnValue = "cancel";
    confirmInput.value = "";
    confirmExecute.disabled = true;
    return new Promise(resolve => {
      pendingConfirmation = resolve;
      updateControls();
      try {
        confirmDialog.showModal();
        confirmInput.focus();
      } catch {
        pendingConfirmation = null;
        purpose.textContent = "Could not open the confirmation dialog. The command was not run.";
        updateControls();
        resolve(false);
      }
    });
  }

  confirmDialog.addEventListener("close", () => {
    const resolve = pendingConfirmation;
    const confirmed = confirmDialog.returnValue === "confirm" && confirmInput.value === "execute";
    pendingConfirmation = null;
    confirmInput.value = "";
    confirmExecute.disabled = true;
    updateControls();
    resolve?.(confirmed);
    if (opened) input.focus({ preventScroll: true });
  });
  confirmDialog.addEventListener("cancel", event => {
    event.preventDefault();
    confirmDialog.close("cancel");
  });
  confirmInput.addEventListener("input", () => {
    confirmExecute.disabled = confirmInput.value !== "execute";
  });
  element("terminal-confirm-form").addEventListener("submit", event => {
    event.preventDefault();
    if (pendingConfirmation && confirmInput.value === "execute") confirmDialog.close("confirm");
  });
  element("terminal-confirm-cancel").addEventListener("click", () => confirmDialog.close("cancel"));
  confirmDialog.addEventListener("keydown", event => event.stopPropagation());

  async function runCommand() {
    if (runningId || pendingRun || pendingConfirmation || !opened) return;
    const command = normalizeCommand(input.value);
    const commandRevision = inputRevision;
    if (!currentAssessment || currentAssessment.command !== command) {
      await review();
      return;
    }
    const assessment = currentAssessment;
    if (assessment.risk === "danger") {
      const confirmed = await confirmHighRisk(command, assessment);
      if (!confirmed || !opened || currentAssessment !== assessment || normalizeCommand(input.value) !== command) return;
    }
    const id = crypto.randomUUID();
    const run = addRun(id, command, language);
    runningId = id;
    history.record(command);
    updateControls();
    try {
      await closing;
      await ready;
      if (!opened || runningId !== id) return;
      if (connectionError) throw new Error("Could not connect the terminal output stream. Reopen Pebble and try again.");
      pendingRun = invoke("run_powershell", { id, command });
      await pendingRun;
      hasSession = true;
      if (inputRevision === commandRevision && normalizeCommand(input.value) === command) {
        input.value = "";
        inputRevision++;
        input.setSelectionRange?.(0, 0);
        updateControls();
      }
    } catch (error) {
      appendOutput({ id, text: String(error?.message || error) + "\n" });
      finishRun({ id, exit_code: -1, reason: "completed" });
    } finally {
      pendingRun = null;
      if (!opened && !run.finished) finishRun({ id, exit_code: -1, reason: "stopped" });
      updateControls();
    }
  }

  async function stop(force = false) {
    if (!force && !runningId && !hasSession && !pendingRun) return;
    stopButton.disabled = true;
    const id = runningId;
    try {
      if (pendingRun) await pendingRun.catch(() => {});
      await invoke("stop_powershell");
      hasSession = false;
      if (id) finishRun({ id, exit_code: -1, reason: "stopped" });
    } catch (error) {
      if (id) appendOutput({ id, text: `Could not stop PowerShell: ${String(error?.message || error)}\n` });
      updateControls();
    }
  }

  function close() {
    opened = false;
    if (pendingConfirmation) confirmDialog.close("cancel");
    panel.hidden = true;
    reviewSequence++;
    clearTimeout(reviewTimer);
    closing = stop(true);
    onLayoutChange();
    return closing;
  }

  element("terminal-close").addEventListener("click", () => { void close(); });
  element("terminal-form").addEventListener("submit", event => {
    event.preventDefault();
    void runCommand();
  });
  stopButton.addEventListener("click", () => { void stop(); });
  reviewButton.addEventListener("click", () => { void review(true); });
  input.addEventListener("input", () => {
    inputRevision++;
    language = "powershell";
    currentAssessment = null;
    reviewSequence++;
    purpose.textContent = "Reviewing your edited command…";
    risk.textContent = "Not reviewed";
    risk.className = "terminal-risk pending";
    updateControls();
    clearTimeout(reviewTimer);
    reviewTimer = setTimeout(() => { void review(); }, 450);
  });
  input.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      if (!runningId && !event.repeat) void runCommand();
    } else if (!runningId && !event.shiftKey && !event.ctrlKey && !event.altKey &&
        ((event.key === "ArrowUp" && !input.value.slice(0, input.selectionStart).includes("\n")) ||
         (event.key === "ArrowDown" && !input.value.slice(input.selectionEnd).includes("\n")))) {
      event.preventDefault();
      input.value = event.key === "ArrowUp" ? history.previous(input.value) : history.next();
      inputRevision++;
      language = "powershell";
      input.setSelectionRange?.(input.value.length, input.value.length);
      void review();
    }
  });

  return { get isOpen() { return opened; }, get isConfirming() { return !!pendingConfirmation; }, open, stage, close };
}
