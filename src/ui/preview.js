import createDOMPurify from "dompurify";
import MarkdownIt from "markdown-it";
const markdownRenderer = new MarkdownIt({ html: false });

function purifier() {
  return typeof window === "undefined" ? null : createDOMPurify(window);
}

export function renderPreview(markdown) {
  const purified = purifier();
  const cleanSource = purified
    ? purified.sanitize(markdown, { ALLOWED_TAGS: [], ALLOWED_ATTR: [] })
    : markdown.replace(/<[^>]*>/g, "").replace(/javascript:/gi, "");
  const candidate = markdownRenderer.render(cleanSource);
  return purified ? purified.sanitize(candidate, { USE_PROFILES: { html: true } }) : candidate;
}

export function sanitizeBookHtml(html) {
  const purified = purifier();
  return purified ? purified.sanitize(html, {
    ALLOWED_TAGS: ["p", "h1", "h2", "h3", "h4", "h5", "h6", "figure", "img", "figcaption", "table",
      "thead", "tbody", "tr", "td", "th", "blockquote", "aside", "pre", "div", "span", "hr", "strong", "em"],
    ALLOWED_ATTR: ["src", "alt", "class", "rowspan", "colspan"],
    ALLOW_DATA_ATTR: false,
  }) : "";
}
