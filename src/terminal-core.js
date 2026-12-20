export const RISK_LABELS = {
  safe: "Safe",
  check: "Check before execution",
  danger: "⚠ Caution",
};

export function normalizeCommand(command) {
  return command.replace(/\r\n?/g, "\n").trim();
}

export function validateCommand(command) {
  const normalized = normalizeCommand(command);
  if (!normalized) throw new Error("Select a code block or enter a PowerShell command.");
  if (normalized.includes("\0") || new TextEncoder().encode(normalized).length > 65536) {
    throw new Error("Commands must fit within 64 KB and cannot contain null characters.");
  }
  return normalized;
}

export function isCompleteCodeFence(raw) {
  const opening = raw.match(/^ {0,3}(`{3,}|~{3,})[^\n]*\n/);
  if (!opening) return false;
  const fence = opening[1];
  const lastLine = raw.trimEnd().split("\n").at(-1);
  return new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`).test(lastLine);
}

export function parseAssessment(content) {
  const raw = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const result = JSON.parse(raw);
  if (!result || typeof result.purpose !== "string" || !result.purpose.trim() ||
      typeof result.risk !== "string" || !Object.hasOwn(RISK_LABELS, result.risk)) {
    throw new Error("The command explanation was incomplete. Try reviewing it again.");
  }
  return { purpose: result.purpose.trim().slice(0, 1200), risk: result.risk };
}

export function createAssessmentCache(load, capacity = 100) {
  const cache = new Map();
  return {
    get(command, language = "powershell") {
      const normalized = validateCommand(command);
      const key = normalized; // Every block runs in the same PowerShell environment.
      if (cache.has(key)) {
        const cached = cache.get(key);
        cache.delete(key);
        cache.set(key, cached);
        return cached;
      }
      const pending = Promise.resolve().then(() => load(normalized, language));
      cache.set(key, pending);
      while (cache.size > capacity) cache.delete(cache.keys().next().value);
      pending.catch(() => { if (cache.get(key) === pending) cache.delete(key); });
      return pending;
    },
    delete(command) {
      cache.delete(normalizeCommand(command));
    },
  };
}

export class CommandHistory {
  constructor(limit = 100) {
    this.limit = limit;
    this.commands = [];
    this.reset();
  }
  reset() { this.cursor = this.commands.length; this.draft = ""; }
  record(command) {
    if (this.commands.at(-1) !== command) this.commands.push(command);
    if (this.commands.length > this.limit) this.commands.shift();
    this.reset();
  }
  previous(draft) {
    if (this.cursor === this.commands.length) this.draft = draft;
    if (this.cursor > 0) this.cursor--;
    return this.commands[this.cursor] ?? draft;
  }
  next() {
    if (this.cursor < this.commands.length) this.cursor++;
    return this.commands[this.cursor] ?? this.draft;
  }
}

export function getPanelGeometry(baseX, monitorWidth, terminalOpen, width = 560, gap = 12) {
  const columnWidth = terminalOpen ? Math.min(width, Math.floor((monitorWidth - 32 - gap) / 2)) : width;
  const windowWidth = terminalOpen ? columnWidth * 2 + gap : width;
  return { columnWidth, windowWidth, x: baseX - (windowWidth - width) / 2 };
}
