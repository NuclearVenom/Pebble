import { escapeHtml } from "./renderers/loader-utils.js";

// AI-generated markup must never gain access to native terminal commands.
// If the sanitizer fails to load, show escaped source instead of raw HTML.
export function sanitizeResponseHtml(html, purifier = globalThis.DOMPurify) {
  if (!purifier?.sanitize) return escapeHtml(html);
  return purifier.sanitize(html, {
    FORBID_TAGS: ["script", "iframe", "object", "embed", "form", "input", "textarea", "button", "style", "link", "meta", "base"],
    ALLOW_DATA_ATTR: false,
    SANITIZE_NAMED_PROPS: true,
  });
}
