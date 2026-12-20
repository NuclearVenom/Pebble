import { MAX_FILES, MAX_ATTACHMENT_CHARS, readAttachment, createUserMessage } from "./attachments.js";

const READING_NOTICE = "Files are still being read. Wait a moment before sending.";

export function createAttachmentUI({ button, picker, region, list, status, dropTarget, isBusy, onChange, onAdd, onProcessingChange }) {
  let entries = [];
  let pickerOpen = false;
  let dragDepth = 0;
  let notice = "";

  function render() {
    list.replaceChildren();
    for (const entry of entries) {
      const chip = document.createElement("div");
      chip.setAttribute("role", "listitem");
      chip.className = `attachment-chip${entry.error ? " attachment-error" : ""}`;
      const label = document.createElement("span");
      label.className = "attachment-name";
      label.textContent = entry.file.name + (entry.loading ? " · Processing…" : "");
      label.title = entry.error || entry.file.name;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "attachment-remove";
      remove.textContent = "×";
      remove.setAttribute("aria-label", `Remove ${entry.file.name}`);
      remove.addEventListener("click", () => {
        entries = entries.filter(item => item !== entry);
        notice = "";
        render();
      });
      chip.append(label, remove);
      list.appendChild(chip);
    }
    const errors = entries.filter(entry => entry.error).map(entry => `${entry.file.name}: ${entry.error}`);
    const processingCount = entries.filter(entry => entry.loading).length;
    const processingText = processingCount ? (processingCount === 1 ? "Processing file..." : "Processing files...") : "";
    status.textContent = [processingText, notice, ...errors].filter(Boolean).join(" ");
    status.classList.toggle("processing", processingCount > 0 && !notice && !errors.length);
    status.hidden = !status.textContent;
    region.hidden = !entries.length && !status.textContent;
    onChange();
    onProcessingChange?.(processingCount);
  }

  async function addFiles(files) {
    if (isBusy()) {
      notice = "Wait for the current answer before attaching files.";
      render();
      return;
    }
    notice = "";
    onAdd?.();
    const added = [];
    for (const file of files) {
      if (entries.some(entry => entry.file.name === file.name && entry.file.size === file.size &&
          entry.file.lastModified === file.lastModified)) continue;
      if (entries.length >= MAX_FILES) {
        notice = "Attach up to 5 files at a time. Remove a file to add another.";
        break;
      }
      const entry = { file, loading: true, attachment: null, error: "" };
      entries.push(entry);
      added.push(entry);
    }
    render();
    // Read sequentially so multiple PDFs do not compete for memory.
    for (const entry of added) {
      if (!entries.includes(entry)) continue;
      try {
        const attachment = await readAttachment(entry.file);
        if (!entries.includes(entry)) continue;
        const total = entries.reduce((sum, item) => sum + (item.attachment?.text.length || 0), 0);
        if (total + attachment.text.length > MAX_ATTACHMENT_CHARS) {
          throw new Error("Attachments exceed 120,000 characters. Remove a file or use shorter documents.");
        }
        entry.attachment = attachment;
      } catch (error) {
        entry.error = error?.message || "Could not read this file.";
      } finally {
        entry.loading = false;
        if (!entries.some(item => item.loading) && notice === READING_NOTICE) notice = "";
        if (entries.includes(entry)) render();
      }
    }
  }

  button.addEventListener("mousedown", event => event.preventDefault());
  button.addEventListener("click", () => {
    if (isBusy()) return;
    pickerOpen = true;
    picker.click();
  });
  picker.addEventListener("change", () => {
    pickerOpen = false;
    const files = Array.from(picker.files || []);
    picker.value = ""; // Choosing the same file again must still fire change.
    void addFiles(files);
  });
  picker.addEventListener("cancel", () => { pickerOpen = false; });
  // Older WebViews may not emit cancel. Give change time to fire on return.
  window.addEventListener("focus", () => {
    setTimeout(() => { pickerOpen = false; }, 300);
  });

  function resetDrag() {
    dragDepth = 0;
    dropTarget.classList.remove("file-drag-over");
  }
  function isFileDrag(event) {
    return Array.from(event.dataTransfer?.types || []).includes("Files");
  }
  document.addEventListener("dragenter", event => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth++;
    if (!isBusy()) dropTarget.classList.add("file-drag-over");
  });
  document.addEventListener("dragover", event => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = isBusy() ? "none" : "copy";
  });
  document.addEventListener("dragleave", event => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    if (--dragDepth <= 0) resetDrag();
  });
  document.addEventListener("drop", event => {
    // Never let the WebView navigate to a dropped file or URL.
    event.preventDefault();
    resetDrag();
    if (event.dataTransfer?.files.length) void addFiles(Array.from(event.dataTransfer.files));
  });
  window.addEventListener("blur", resetDrag);

  return {
    get hasFiles() { return entries.length > 0; },
    get pickerOpen() { return pickerOpen; },
    prepareMessage(prompt) {
      if (entries.some(entry => entry.loading)) {
        notice = READING_NOTICE;
        render();
        return null;
      }
      if (entries.some(entry => entry.error)) {
        notice = "Remove unreadable attachments before sending.";
        render();
        return null;
      }
      return createUserMessage(prompt, entries.map(entry => entry.attachment));
    },
    clear() {
      entries = [];
      notice = "";
      resetDrag();
      render();
    },
  };
}
