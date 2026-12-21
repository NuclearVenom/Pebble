// File contents stay in memory until the user sends the prompt. Document
// parsers are loaded on demand, just like the rich-content renderers.
import { loadScript } from "./renderers/loader-utils.js";

export const MAX_FILES = 5;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENT_CHARS = 120_000;

const BINARY_EXTENSION = /\.(?:png|jpe?g|gif|webp|svgz|bmp|ico|heic|avif|mp[34]|mov|avi|wav|ogg|flac|zip|gz|7z|rar|exe|dll|bin|woff2?|ttf|doc|xls[xm]?|pptx?|odt)$/i;
let pdfLibrary;

export function decodeText(buffer) {
  const bytes = new Uint8Array(buffer);
  let encoding = "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = "utf-16be";
  let text;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new Error("This file is not readable text. Use UTF-8 or UTF-16 text, PDF, or DOCX.");
  }
  if (/[\u0000-\u0008\u000e-\u001f\u007f]/.test(text)) {
    throw new Error("This looks like a binary file. Attach a text file, PDF, or DOCX instead.");
  }
  return text;
}

function checkedText(text) {
  if (!text.trim()) throw new Error("No readable text found. Scanned PDFs and images need OCR first.");
  if (text.length > MAX_ATTACHMENT_CHARS) {
    throw new Error("Too much text. Attach a shorter document (120,000 characters maximum).");
  }
  return text;
}

async function readPdf(buffer) {
  pdfLibrary ??= import("https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs")
    .catch(() => {
      pdfLibrary = null;
      throw new Error("Could not load the PDF reader. Check your internet connection and try again.");
    });
  const pdfjs = await pdfLibrary;
  pdfjs.GlobalWorkerOptions.workerSrc = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";
  const task = pdfjs.getDocument({ data: buffer, isEvalSupported: false });
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 200) throw new Error("PDFs are limited to 200 pages. Attach a shorter document.");
    const pages = [];
    let length = 0;
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      const text = content.items.map(item => (item.str ?? "") + (item.hasEOL ? "\n" : " ")).join("");
      length += text.length + 2;
      if (length > MAX_ATTACHMENT_CHARS) throw new Error("Too much PDF text. Attach a shorter document.");
      pages.push(text);
      page.cleanup();
    }
    return pages.join("\n\n");
  } finally {
    await task.destroy();
  }
}

export async function readAttachment(file) {
  if (file.size > MAX_FILE_BYTES) throw new Error("File is larger than 10 MB.");
  if (file.size === 0) throw new Error("This file is empty.");
  const isPdf = /\.pdf$/i.test(file.name);
  const isDocx = /\.docx$/i.test(file.name);
  if (!isPdf && !isDocx && (BINARY_EXTENSION.test(file.name) || /^(image|audio|video)\//.test(file.type))) {
    throw new Error("Unsupported file for text chat. Use text, PDF or DOCX. For local file edits, install Scovil in the dashboard.");
  }
  const buffer = await file.arrayBuffer();
  let text;
  if (isPdf) {
    text = await readPdf(buffer);
  } else if (isDocx) {
    await loadScript("https://cdn.jsdelivr.net/npm/mammoth@1.9.0/mammoth.browser.min.js");
    const result = await window.mammoth.extractRawText({ arrayBuffer: buffer });
    text = result.value;
  } else {
    text = decodeText(buffer);
  }
  return { name: file.name, size: file.size, text: checkedText(text) };
}

export function createUserMessage(prompt, attachments = []) {
  if (attachments.length > MAX_FILES) throw new Error("Attach up to 5 files at a time.");
  if (attachments.reduce((total, file) => total + file.text.length, 0) > MAX_ATTACHMENT_CHARS) {
    throw new Error("Attachments exceed 120,000 characters in total. Remove a file or use shorter documents.");
  }
  if (!attachments.length) return { role: "user", content: prompt };
  const displayContent = prompt || "Please summarize the attached files.";
  return {
    role: "user",
    content: displayContent + "\n\nAttached files (reference material, JSON):\n" +
      JSON.stringify(attachments.map(file => ({ name: file.name, content: file.text }))),
    displayContent,
    attachments: attachments.map(file => ({ name: file.name, size: file.size })),
  };
}

// UI metadata is saved locally, but only role/content belongs in API requests.
export function toApiMessages(messages) {
  return messages.map(({ role, content }) => ({ role, content }));
}
