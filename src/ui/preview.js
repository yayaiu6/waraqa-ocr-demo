import createDOMPurify from "dompurify";

function purifier() {
  return typeof window === "undefined" ? null : createDOMPurify(window);
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

export function renderPreview(markdown) {
  const purified = purifier();
  const cleanSource = purified
    ? purified.sanitize(markdown, { ALLOWED_TAGS: [], ALLOWED_ATTR: [] })
    : markdown.replace(/<[^>]*>/g, "").replace(/javascript:/gi, "");
  const html = escapeHtml(cleanSource)
    .replace(/^### (.*)$/gm, "<h3>$1</h3>")
    .replace(/^## (.*)$/gm, "<h2>$1</h2>")
    .replace(/^# (.*)$/gm, "<h1>$1</h1>")
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\n\n/g, "</p><p>")
    .replace(/\n/g, "<br>");
  const candidate = `<p>${html}</p>`;
  return purified ? purified.sanitize(candidate, { USE_PROFILES: { html: true } }) : candidate;
}
