/**
 * Dependency-free HTML to Markdown for model reading.
 *
 * Tags are parsed into a small tree and rendered, so malformed or deeply
 * nested markup degrades to text instead of corrupting the document around it.
 * The conversion is deliberately lossy: images, media, forms, and elements
 * without textual content are dropped, because the consumer reads text.
 *
 * @module @douglarek/dsh-cpa-search-provider/html-to-markdown
 */

/** Subtrees whose text is never page content. */
const NON_CONTENT_ELEMENTS =
  "script|style|noscript|template|svg|canvas|iframe|object|embed";

/**
 * Drop comments and non-content subtrees.
 * @param html - decoded HTML.
 * @returns the markup without comments or non-content elements.
 */
export function stripNonContentHtml(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(
      new RegExp("<(" + NON_CONTENT_ELEMENTS + ")\\b[\\s\\S]*?<\\/\\1>", "gi"),
      " ",
    );
}

/** Inline declaration that keeps a subtree out of the rendered page. */
const HAS_HIDDEN_VISIBILITY = /visibility\s*:\s*(?:hidden|collapse)\b/i;
const HIDDEN_VISIBILITY = /visibility\s*:\s*(?:hidden|collapse)\b\s*;?/gi;

/**
 * Drop inline "visibility: hidden" declarations. Article pages ship the body
 * hidden and reveal it from an inline script, and a reader that never runs
 * that script would otherwise see an empty page.
 * @param html - HTML that already passed {@link stripNonContentHtml}.
 * @returns the markup with those declarations removed.
 */
export function revealScriptHiddenContent(html) {
  return html.replace(
    /style\s*=\s*(["'])([\s\S]*?)\1/gi,
    (match, quote, declarations) => {
      if (!HAS_HIDDEN_VISIBILITY.test(declarations)) return match;
      const kept = declarations
        .replace(HIDDEN_VISIBILITY, "")
        .replace(/\s*;\s*;+/g, ";")
        .replace(/^;\s*/, "")
        .replace(/;\s*$/, "")
        .trim();
      return kept ? "style=" + quote + kept + quote : "";
    },
  );
}

/** Attribute marking the read hint a provider may add for a long page. */
export const READ_HINT_MARKER = 'data-dsh-hint="web_read"';

/**
 * Build the one-line hint that points a reader at the sectioned tool, wrapped
 * in a marked paragraph so a section reader can remove it again.
 * @param text - hint text.
 * @returns the marked HTML paragraph.
 */
export function readHintParagraph(text) {
  return "<p " + READ_HINT_MARKER + ">" + text + "</p>";
}

/**
 * Remove the read hint from fetched HTML, so section offsets and section text
 * never include a hint addressed to the whole-page reader.
 * @param html - HTML that may carry the hint.
 * @returns the HTML without it.
 */
export function stripReadHint(html) {
  return html.replace(
    new RegExp("<p\\b[^>]*" + READ_HINT_MARKER + "[^>]*>[\\s\\S]*?<\\/p>", "gi"),
    "",
  );
}

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  mdash: "\u2014", ndash: "\u2013", hellip: "\u2026", lsquo: "\u2018",
  rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d", laquo: "\u00ab",
  raquo: "\u00bb", copy: "\u00a9", reg: "\u00ae", trade: "\u2122",
  times: "\u00d7", divide: "\u00f7", middot: "\u00b7", bull: "\u2022",
  deg: "\u00b0", plusmn: "\u00b1", frac12: "\u00bd", frac14: "\u00bc",
  frac34: "\u00be", yen: "\u00a5", euro: "\u20ac", pound: "\u00a3",
  sect: "\u00a7", para: "\u00b6", dagger: "\u2020", larr: "\u2190",
  rarr: "\u2192", uarr: "\u2191", darr: "\u2193", harr: "\u2194",
  ensp: " ", emsp: " ", thinsp: " ",
};

/**
 * Decode the entity references that carry meaning in prose. Unknown names stay
 * verbatim so the text never silently loses a character.
 * @param text - text that may contain entities.
 * @returns the decoded text.
 */
export function decodeEntities(text) {
  return text.replace(
    /&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi,
    (match, body) => {
      if (body.startsWith("#")) {
        const hex = body[1] === "x" || body[1] === "X";
        const code = hex
          ? Number.parseInt(body.slice(2), 16)
          : Number(body.slice(1));
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code);
          } catch {
            return match;
          }
        }
        return match;
      }
      return NAMED_ENTITIES[body.toLowerCase()] ?? match;
    },
  );
}

const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
  "param", "source", "track", "wbr",
]);

const TAG =
  /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<![^>]*>|<\?[\s\S]*?\?>|<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;

/**
 * Parse an attribute list into decoded name and value pairs.
 * @param source - the attribute text between the tag name and its bracket.
 * @returns the attribute map.
 */
function parseAttributes(source) {
  const attrs = {};
  for (const match of source.matchAll(
    /([\w:-]+)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g,
  )) {
    attrs[match[1].toLowerCase()] = decodeEntities(
      match[3] ?? match[4] ?? match[5] ?? "",
    );
  }
  return attrs;
}

/**
 * Build a tag tree from markup. An unclosed element ends at the end of input,
 * and a stray closing tag is ignored, so broken markup still yields text.
 * @param html - markup without comments or non-content subtrees.
 * @returns the synthetic root node.
 */
function parseHtml(html) {
  const root = { name: "#root", attrs: {}, children: [] };
  const stack = [root];
  let last = 0;
  for (const match of html.matchAll(TAG)) {
    const text = html.slice(last, match.index);
    if (text) stack[stack.length - 1].children.push({ text });
    last = match.index + match[0].length;
    if (match[1] !== undefined) {
      stack[stack.length - 1].children.push({ text: match[1] });
      continue;
    }
    if (match[3] === undefined) continue;
    const name = match[3].toLowerCase();
    if (match[2] === "/") {
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].name === name) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const node = { name, attrs: parseAttributes(match[4] ?? ""), children: [] };
    stack[stack.length - 1].children.push(node);
    if (!VOID_ELEMENTS.has(name) && !/\/\s*$/.test(match[4] ?? "")) {
      stack.push(node);
    }
  }
  const tail = html.slice(last);
  if (tail) stack[stack.length - 1].children.push({ text: tail });
  return root;
}

/** Inline wrappers rendered as a matching pair of Markdown markers. */
const INLINE_MARKS = {
  strong: "**", b: "**", em: "*", i: "*", del: "~~", s: "~~", strike: "~~",
};

/** Block elements whose content always starts a new paragraph. */
const PARAGRAPH_ELEMENTS = new Set([
  "article", "aside", "details", "div", "dl", "fieldset", "figure", "footer",
  "form", "header", "main", "nav", "section",
]);

/** The inline-code marker and the fenced-code marker, kept as constants. */
const TICK = String.fromCharCode(96);
const FENCE = "~~~";

/**
 * Collapse whitespace inside one text run, so source indentation and line
 * wrapping do not reach the model as noise.
 * @param text - decoded text.
 * @returns the single-spaced text.
 */
function collapse(text) {
  return text.replace(/\s+/g, " ");
}

/**
 * All text below a node, used for code blocks where markup is not rendered.
 * @param node - parsed node.
 * @returns the raw text.
 */
function textContent(node) {
  if (node.text !== undefined) return node.text;
  return (node.children ?? []).map(textContent).join("");
}

/**
 * Render a node list.
 * @param children - parsed children.
 * @returns Markdown.
 */
function renderChildren(children) {
  let output = "";
  for (const child of children) output += renderNode(child);
  return output;
}

/**
 * Render one list, numbering ordered items and indenting their continuation
 * lines so nested lists keep their structure.
 * @param node - a list node.
 * @param ordered - whether the list is ordered.
 * @returns Markdown.
 */
function renderList(node, ordered) {
  const blocks = [];
  let index = 0;
  for (const child of node.children ?? []) {
    if (child.name !== "li") {
      blocks.push(renderNode(child).trim());
      continue;
    }
    index += 1;
    const marker = ordered ? index + ". " : "- ";
    const indent = " ".repeat(marker.length);
    const lines = renderChildren(child.children ?? []).trim().split("\n");
    const head = marker + (lines.shift() ?? "");
    const rest = lines.map((line) =>
      line.trim() === "" ? "" : indent + line.trimStart(),
    );
    blocks.push([head, ...rest].join("\n"));
  }
  return "\n\n" + blocks.join("\n") + "\n\n";
}

/**
 * Render a table as a Markdown table with a header separator.
 * @param node - a table node.
 * @returns Markdown.
 */
function renderTable(node) {
  const rows = [];
  const collect = (parent) => {
    for (const child of parent.children ?? []) {
      if (child.name === "tr") rows.push(child);
      else if (["thead", "tbody", "tfoot"].includes(child.name)) collect(child);
    }
  };
  collect(node);
  if (rows.length === 0) return "";
  const cells = rows.map((row) =>
    (row.children ?? [])
      .filter((cell) => cell.name === "td" || cell.name === "th")
      .map((cell) =>
        collapse(renderChildren(cell.children ?? [])).trim().replace(/\|/g, "\\|"),
      ),
  );
  const width = Math.max(...cells.map((row) => row.length));
  const pad = (row) => {
    const copy = [...row];
    while (copy.length < width) copy.push("");
    return copy;
  };
  const lines = [];
  cells.forEach((row, index) => {
    lines.push("| " + pad(row).join(" | ") + " |");
    if (index === 0) {
      lines.push(
        "| " + Array.from({ length: width }, () => "---").join(" | ") + " |",
      );
    }
  });
  return "\n\n" + lines.join("\n") + "\n\n";
}

/**
 * Render one parsed node to Markdown.
 * @param node - parsed node.
 * @returns Markdown.
 */
function renderNode(node) {
  if (node.text !== undefined) return collapse(decodeEntities(node.text));
  const name = node.name;
  if (/^h[1-6]$/.test(name)) {
    const level = Number(name[1]);
    const content = collapse(renderChildren(node.children ?? [])).trim();
    return content ? "\n\n" + "#".repeat(level) + " " + content + "\n\n" : "";
  }
  if (PARAGRAPH_ELEMENTS.has(name)) {
    return "\n\n" + renderChildren(node.children ?? []) + "\n\n";
  }
  switch (name) {
    case "br":
      return "\n";
    case "hr":
      return "\n\n---\n\n";
    case "p":
    case "dd":
    case "figcaption":
      return "\n\n" + renderChildren(node.children ?? []).trim() + "\n\n";
    case "summary":
    case "dt": {
      const content = collapse(renderChildren(node.children ?? [])).trim();
      return content ? "\n\n**" + content + "**\n\n" : "";
    }
    case "blockquote": {
      const content = renderChildren(node.children ?? []).trim();
      if (!content) return "";
      const quoted = content
        .split("\n")
        .map((line) => (line === "" ? ">" : "> " + line))
        .join("\n");
      return "\n\n" + quoted + "\n\n";
    }
    case "pre": {
      const code = textContent(node).replace(/^\n/, "").trimEnd();
      return code ? "\n\n" + FENCE + "\n" + code + "\n" + FENCE + "\n\n" : "";
    }
    case "code": {
      const code = textContent(node).trim().replace(/[\r\n]+/g, " ");
      const safe = code.split(TICK).join("'");
      return safe ? TICK + safe + TICK : "";
    }
    case "ul":
      return renderList(node, false);
    case "ol":
      return renderList(node, true);
    case "li":
      return "\n\n- " + renderChildren(node.children ?? []).trim() + "\n\n";
    case "table":
      return renderTable(node);
    case "a": {
      const href = (node.attrs.href ?? "").trim();
      const label = collapse(renderChildren(node.children ?? [])).trim() || href;
      if (!href || /^javascript:/i.test(href) || href.startsWith("#")) return label;
      return "[" + label + "](" + href.replace(/\s+/g, "%20").replace(/\)/g, "%29") + ")";
    }
    case "img":
    case "input":
    case "button":
    case "select":
    case "textarea":
    case "video":
    case "audio":
      return "";
    default: {
      const mark = INLINE_MARKS[name];
      if (mark !== undefined) {
        const content = renderChildren(node.children ?? []).trim();
        return content ? mark + content + mark : "";
      }
      return renderChildren(node.children ?? []);
    }
  }
}

/**
 * Convert HTML to Markdown for a model reader.
 * @param html - raw or partially sanitized HTML.
 * @returns Markdown with paragraphs, headings, lists, links, code, and tables.
 */
export function htmlToMarkdown(html) {
  const tree = parseHtml(stripNonContentHtml(html));
  return renderChildren(tree.children)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
