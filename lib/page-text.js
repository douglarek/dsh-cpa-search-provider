/**
 * Pure text paging for the web_read tool: split Markdown into sections and
 * return one bounded window at a time. No I/O and no dependencies, so the tool
 * body stays about fetching and the paging rules stay testable.
 *
 * @module @douglarek/dsh-cpa-search-provider/page-text
 */

/** A Markdown heading line outside a code fence. */
const HEADING = /^(#{1,6})\s+(.+?)\s*$/;
/** A code fence, so headings inside code are not treated as sections. */
const FENCE = new RegExp("^\\s*(~~~|" + String.fromCharCode(96).repeat(3) + ")");

/**
 * Split a document into sections. A page with at least two headings keeps its
 * heading structure; a page without one is cut into limit-sized parts at
 * paragraph boundaries, so a long heading-less article still has an outline.
 * @param markdown - the page as Markdown.
 * @param limit - the part size used for heading-less documents.
 * @returns sections with indexes, titles, and character ranges.
 */
export function splitSections(markdown, limit) {
  const total = markdown.length;
  const headings = [];
  let fenced = false;
  let position = 0;
  for (const line of markdown.split("\n")) {
    if (FENCE.test(line)) {
      fenced = !fenced;
    } else if (!fenced) {
      const match = HEADING.exec(line);
      if (match !== null) {
        headings.push({
          level: match[1].length,
          title: match[2],
          start: position,
        });
      }
    }
    position += line.length + 1;
  }
  if (headings.length >= 2 || (headings.length === 1 && total <= limit)) {
    return headingSections(markdown, headings, total);
  }
  return chunkSections(markdown, limit);
}

/**
 * Sections delimited by headings; text before the first heading becomes an
 * intro section when it carries content.
 * @param markdown - the page as Markdown.
 * @param headings - heading positions in document order.
 * @param total - document length.
 * @returns sections.
 */
function headingSections(markdown, headings, total) {
  const sections = [];
  const prefix = headings[0].start > 0 ? markdown.slice(0, headings[0].start) : "";
  if (prefix.trim() !== "") {
    sections.push({
      index: 0,
      level: 0,
      title: "Intro",
      start: 0,
      end: headings[0].start,
    });
  }
  headings.forEach((heading, index) => {
    const end = index + 1 < headings.length ? headings[index + 1].start : total;
    sections.push({
      index: sections.length,
      level: heading.level,
      title: heading.title,
      start: heading.start,
      end,
    });
  });
  return sections;
}

/**
 * Fixed-size parts cut at the last paragraph break, titled by their first line.
 * @param markdown - the page as Markdown.
 * @param limit - target part size in characters.
 * @returns sections.
 */
function chunkSections(markdown, limit) {
  const sections = [];
  let start = 0;
  while (start < markdown.length) {
    let end = Math.min(start + limit, markdown.length);
    if (end < markdown.length) {
      const cut = markdown.lastIndexOf("\n\n", end);
      if (cut > start + Math.floor(limit / 2)) end = cut + 2;
    }
    const firstLine = markdown
      .slice(start, end)
      .split("\n")
      .find((line) => line.trim() !== "");
    const title = (firstLine ?? "")
      .replace(/^#+\s*/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/[*_~]/g, "")
      .trim()
      .slice(0, 60);
    sections.push({
      index: sections.length,
      level: 0,
      title: title === "" ? "Part " + (sections.length + 1) : title,
      start,
      end,
    });
    start = end;
  }
  return sections;
}

/**
 * Resolve one read request to a character window.
 * @param markdown - the page as Markdown.
 * @param sections - sections from {@link splitSections}.
 * @param request - section scopes the window; offset positions it.
 * @returns the window, its section (when one applies), and how to continue.
 */
export function readWindow(markdown, sections, request) {
  const total = markdown.length;
  const limit = request.limit;
  let start;
  let end;
  let boundary;
  let section;
  if (request.section !== undefined) {
    section = sections[request.section];
    const requested =
      request.offset === undefined ? section.start : request.offset;
    start = Math.min(Math.max(requested, section.start), section.end);
    boundary = section.end;
    end = Math.min(start + limit, boundary);
  } else {
    start = Math.min(Math.max(request.offset ?? 0, 0), total);
    boundary = total;
    end = Math.min(start + limit, total);
    section = sections.find(
      (entry) => start >= entry.start && start < entry.end,
    );
  }
  const nextOffset = end < boundary ? end : undefined;
  const nextSection =
    section !== undefined &&
    nextOffset === undefined &&
    section.index + 1 < sections.length
      ? section.index + 1
      : undefined;
  return {
    start,
    end,
    text: markdown.slice(start, end),
    section,
    nextOffset,
    nextSection,
  };
}
