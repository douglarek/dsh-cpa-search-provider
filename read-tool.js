/**
 * web_read: read a web page as Markdown one bounded section at a time.
 *
 * The DSH fetch seam returns a whole page and its contract carries no paging
 * request, so sectioned reading is a tool of its own: the first call fetches
 * and converts the page, later calls read cached character windows. A page is
 * therefore downloaded once no matter how many sections the model reads.
 *
 * @module @douglarek/dsh-cpa-search-provider/read-tool
 */

import { defineTool } from "@deepseek-ai/dsh-tools";
import {
  htmlToMarkdown,
  revealScriptHiddenContent,
  stripReadHint,
  stripNonContentHtml,
} from "./lib/html-to-markdown.js";
import { readWindow, splitSections } from "./lib/page-text.js";

export const name = "@douglarek/dsh-cpa-search-provider/read-tool";
export const inject = ["web", "tools"];

const DEFAULTS = {
  defaultLimit: 6_000,
  maxLimit: 20_000,
  minLimit: 500,
  cacheTtlMs: 600_000,
  cacheMaxPages: 16,
};

/**
 * Clamp an integer option into its supported range.
 * @param value - candidate value.
 * @param fallback - value used when the candidate is not a number.
 * @param min - lower bound.
 * @param max - upper bound.
 * @returns the clamped integer.
 */
function clampInteger(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

/**
 * Normalize the plugin configuration.
 * @param input - raw plugin config.
 * @returns the effective configuration.
 */
export function normalizeConfig(input = {}) {
  const config = { ...DEFAULTS, ...(input ?? {}) };
  return {
    defaultLimit: clampInteger(config.defaultLimit, DEFAULTS.defaultLimit, 200, 20_000),
    maxLimit: clampInteger(config.maxLimit, DEFAULTS.maxLimit, 500, 50_000),
    minLimit: clampInteger(config.minLimit, DEFAULTS.minLimit, 1, 10_000),
    cacheTtlMs: clampInteger(config.cacheTtlMs, DEFAULTS.cacheTtlMs, 1_000, 3_600_000),
    cacheMaxPages: clampInteger(config.cacheMaxPages, DEFAULTS.cacheMaxPages, 1, 128),
  };
}

/**
 * Bounded, time-limited page cache. One entry per URL, oldest evicted first
 * and re-read entries moved to the end so a page being read in sections stays.
 */
class PageCache {
  /**
   * @param config - effective configuration.
   */
  constructor(config) {
    this.config = config;
    this.pages = new Map();
  }

  /**
   * @param key - normalized page URL.
   * @returns the cached page, or undefined when absent or expired.
   */
  get(key) {
    const page = this.pages.get(key);
    if (page === undefined) return undefined;
    if (Date.now() - page.fetchedAt > this.config.cacheTtlMs) {
      this.pages.delete(key);
      return undefined;
    }
    this.pages.delete(key);
    this.pages.set(key, page);
    return page;
  }

  /**
   * @param key - normalized page URL.
   * @param page - converted page.
   */
  set(key, page) {
    this.pages.set(key, page);
    while (this.pages.size > this.config.cacheMaxPages) {
      const oldest = this.pages.keys().next().value;
      this.pages.delete(oldest);
    }
  }

  /** Drop every cached page. */
  clear() {
    this.pages.clear();
  }
}

/**
 * Cache key and request URL: the fragment never reaches the server, so two
 * reads of the same page with different fragments share one entry.
 * @param raw - the URL the model passed.
 * @returns the normalized absolute URL without its fragment.
 */
function cacheKey(raw) {
  try {
    const url = new URL(String(raw));
    url.hash = "";
    return url.toString();
  } catch {
    return String(raw);
  }
}

/**
 * Model-facing text for one read.
 * @param value - the canonical tool value.
 * @returns the rendered text.
 */
function renderRead(value) {
  const lines = [];
  if (value.text === undefined) {
    const outline = value.outline ?? [];
    lines.push(
      value.url + " — " + value.totalChars + " characters in " +
        outline.length + " sections (HTTP " + value.statusCode + ")",
    );
    for (const section of outline.slice(0, 40)) {
      lines.push(
        "[" + section.index + "] " + section.title +
          "  (chars " + section.start + "–" + section.end + ")",
      );
    }
    if (outline.length > 40) {
      lines.push("… " + (outline.length - 40) + " more sections; read them by offset.");
    }
    lines.push("");
    lines.push("Read one section: web_read(url, section=0)");
    return lines.join("\n");
  }
  const where = value.section === undefined
    ? "chars " + value.start + "–" + value.end
    : "section " + value.section + ", chars " + value.start + "–" + value.end;
  lines.push(
    value.url + " — " + where + " of " + value.totalChars +
      " (HTTP " + value.statusCode + ")",
  );
  lines.push("");
  lines.push(value.text);
  if (value.nextOffset !== undefined) {
    lines.push("");
    lines.push(
      value.section === undefined
        ? "More: web_read(url, offset=" + value.nextOffset + ")"
        : "More: web_read(url, section=" + value.section + ", offset=" + value.nextOffset + ")",
    );
  }
  if (value.nextSection !== undefined) {
    lines.push("");
    lines.push("Next: web_read(url, section=" + value.nextSection + ")");
  }
  return lines.join("\n");
}

/**
 * Register the web_read tool.
 * @param ctx - the plugin context.
 * @param input - raw plugin config.
 */
export function apply(ctx, input) {
  const config = normalizeConfig(input);
  const cache = new PageCache(config);

  /**
   * Fetch and convert one page, or return the cached conversion.
   * @param key - normalized URL.
   * @param signal - caller cancellation.
   * @returns the page.
   */
  const loadPage = async (key, signal) => {
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const result = await ctx.web.fetch({ url: key }, signal);
    const raw = result.body.content;
    const markdown = result.body.kind === "html"
      ? htmlToMarkdown(
          revealScriptHiddenContent(stripNonContentHtml(stripReadHint(raw))),
        ).trim()
      : raw.trim();
    if (markdown === "") {
      throw new Error("the page at " + key + " yielded no readable text");
    }
    const page = {
      url: result.url || key,
      statusCode: result.statusCode,
      markdown,
      sections: splitSections(markdown, config.defaultLimit),
      fetchedAt: Date.now(),
    };
    cache.set(key, page);
    return page;
  };

  const tool = defineTool({
    name: "web_read",
    description:
      "Read a web page as Markdown one bounded section at a time. The first " +
      "call fetches and caches the page; later calls on the same URL read " +
      "from that cache. Call it without section to get the outline, then read " +
      "sections by index, or pass offset to continue inside a section. Prefer " +
      "it over web_fetch for long pages: web_fetch returns the whole page at " +
      "once, while web_read returns only the requested window.",
    parameters: {
      url: {
        type: "string",
        required: true,
        description: "The HTTP(S) URL to read.",
      },
      section: {
        type: "number",
        description: "Section index from the outline. Omit it to get the outline.",
      },
      offset: {
        type: "number",
        description:
          "Character offset where the window starts, counted inside the " +
          "requested section when one is given, else inside the page.",
      },
      limit: {
        type: "number",
        description:
          "Maximum characters to return, between " + config.minLimit +
          " and " + config.maxLimit + ". Defaults to " + config.defaultLimit + ".",
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          url: { type: "string", required: true },
          statusCode: { type: "integer", required: true },
          totalChars: { type: "integer", required: true },
          outline: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                index: { type: "integer", required: true },
                level: { type: "integer", required: true },
                title: { type: "string", required: true },
                start: { type: "integer", required: true },
                end: { type: "integer", required: true },
              },
            },
          },
          section: { type: "integer" },
          start: { type: "integer" },
          end: { type: "integer" },
          text: { type: "string" },
          nextOffset: { type: "integer" },
          nextSection: { type: "integer" },
        },
      },
      render: (_args, value) => [
        { type: "text", text: renderRead(value) },
      ],
      presentationMeta: (_args, value) => ({
        kind: "web_read",
        url: value.url,
        totalChars: value.totalChars,
      }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const page = await loadPage(cacheKey(args.url), exec.signal);
      const total = page.markdown.length;
      const limit = clampInteger(
        args.limit,
        config.defaultLimit,
        config.minLimit,
        config.maxLimit,
      );
      if (args.section === undefined && args.offset === undefined) {
        return {
          url: page.url,
          statusCode: page.statusCode,
          totalChars: total,
          outline: page.sections.map((section) => ({
            index: section.index,
            level: section.level,
            title: section.title,
            start: section.start,
            end: section.end,
          })),
        };
      }
      let section;
      if (args.section !== undefined) {
        section = Number(args.section);
        if (
          !Number.isInteger(section) ||
          section < 0 ||
          section >= page.sections.length
        ) {
          throw new Error(
            "section " + args.section + " is out of range: the page has " +
              page.sections.length + " sections (0-" +
              (page.sections.length - 1) + ")",
          );
        }
      }
      let offset;
      if (args.offset !== undefined) {
        offset = Number(args.offset);
        if (!Number.isFinite(offset) || offset < 0 || offset >= total) {
          throw new Error(
            "offset " + args.offset + " is outside the page (0-" +
              (total - 1) + " characters)",
          );
        }
      }
      const window = readWindow(page.markdown, page.sections, {
        section,
        offset,
        limit,
      });
      const value = {
        url: page.url,
        statusCode: page.statusCode,
        totalChars: total,
        start: window.start,
        end: window.end,
        text: window.text,
      };
      if (window.section !== undefined) value.section = window.section.index;
      if (window.nextOffset !== undefined) value.nextOffset = window.nextOffset;
      if (window.nextSection !== undefined) value.nextSection = window.nextSection;
      return value;
    },
  });

  ctx.effect(() => {
    const dispose = ctx.tools.register(tool);
    return () => {
      dispose();
      cache.clear();
    };
  }, name + ": web_read");
}
