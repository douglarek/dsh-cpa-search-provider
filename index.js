/**
 * @douglarek/dsh-cpa-search-provider
 *
 * A dependency-free DSH web provider that replaces vendor search backends
 * with the CPA OpenAI-compatible Responses API:
 *
 *   - cpa-search: POST /responses with `web_search_preview`, returning the
 *     model's answer plus its grounded sources.
 *   - cpa-fetch: direct HTTP(S) fetch that converts pages to Markdown, with
 *     manual same-site redirects, size budgets, and a short TTL cache.
 *
 * It is a direct port of the native-search-mcp search/fetch/read flow, but
 * runs as a normal `ctx.web` search/fetch provider. Runtime dependencies:
 * Node.js built-ins only.
 */

import { execFileSync } from "node:child_process";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
} from "./lib/html-to-markdown.js";
import { htmlToMarkdown } from "./lib/html-to-markdown.js";
import { FetchCache } from "./lib/fetch-cache.js";
import { stripBase64DataUris } from "./lib/sanitize.js";

const DEFAULTS = {
  endpoint: "",
  model: "gpt-6-luna",
  reasoningEffort: "low",
  apiKey: "",
  searchProviderId: "cpa-search",
  fetchProviderId: "cpa-fetch",
  searchTimeoutMs: 60_000,
  fetchTimeoutMs: 60_000,
  maxChars: 100_000,
  maxBytes: 10_000_000,
  contextWindowTokens: 200_000,
  fetchCacheTtlMs: 900_000,
  fetchCacheMaxEntries: 128,
  artifactTtlMs: 21_600_000,
  artifactMaxFiles: 64,
};


class CpaWebError extends Error {
  constructor(message, code = "WEB_PROVIDER_ERROR", options) {
    super(message, options);
    this.name = "WebError";
    this.code = code;
  }
}

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

export function normalizeConfig(input = {}) {
  const config = { ...DEFAULTS, ...(input ?? {}) };
  return {
    endpoint: String(config.endpoint ?? "").trim().replace(/\/+$/, ""),
    model: String(config.model ?? "").trim(),
    reasoningEffort: String(
      config.reasoningEffort ?? DEFAULTS.reasoningEffort,
    ).trim(),
    apiKey: String(config.apiKey ?? "").trim(),
    searchProviderId:
      String(config.searchProviderId ?? DEFAULTS.searchProviderId).trim() ||
      DEFAULTS.searchProviderId,
    fetchProviderId:
      String(config.fetchProviderId ?? DEFAULTS.fetchProviderId).trim() ||
      DEFAULTS.fetchProviderId,
    searchTimeoutMs: clampInt(
      config.searchTimeoutMs,
      DEFAULTS.searchTimeoutMs,
      1_000,
      180_000,
    ),
    fetchTimeoutMs: clampInt(
      config.fetchTimeoutMs,
      DEFAULTS.fetchTimeoutMs,
      1_000,
      180_000,
    ),
    maxChars: clampInt(config.maxChars, DEFAULTS.maxChars, 1_000, 500_000),
    maxBytes: clampInt(config.maxBytes, DEFAULTS.maxBytes, 1_024, 10_000_000),
    contextWindowTokens: clampInt(
      config.contextWindowTokens,
      DEFAULTS.contextWindowTokens,
      8_000,
      10_000_000,
    ),
    fetchCacheTtlMs: clampInt(
      config.fetchCacheTtlMs,
      DEFAULTS.fetchCacheTtlMs,
      0,
      3_600_000,
    ),
    fetchCacheMaxEntries: clampInt(
      config.fetchCacheMaxEntries,
      DEFAULTS.fetchCacheMaxEntries,
      1,
      512,
    ),
    artifactTtlMs: clampInt(
      config.artifactTtlMs,
      DEFAULTS.artifactTtlMs,
      60_000,
      604_800_000,
    ),
    artifactMaxFiles: clampInt(
      config.artifactMaxFiles,
      DEFAULTS.artifactMaxFiles,
      1,
      4_096,
    ),
  };
}

class ApiKeyResolver {
  constructor(raw) {
    this.raw = raw;
    this.cached = undefined;
  }

  /** Cheap local check: never spawns a process. */
  configured() {
    if (!this.raw) return false;
    if (this.raw.startsWith("$")) {
      const name = this.raw.slice(1).replace(/^\{|\}$/g, "");
      return Boolean(process.env[name]?.trim());
    }
    return true;
  }

  resolve() {
    if (this.cached !== undefined) return this.cached;
    let key = "";
    if (this.raw.startsWith("!")) {
      const command = this.raw.slice(1).trim();
      try {
        key = execFileSync("/bin/sh", ["-c", command], {
          encoding: "utf8",
          timeout: 5_000,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch (error) {
        throw new CpaWebError(
          `Could not resolve the CPA API key with "${command}": ${error.message}`,
        );
      }
    } else if (this.raw.startsWith("$")) {
      const name = this.raw.slice(1).replace(/^\{|\}$/g, "");
      key = process.env[name]?.trim() ?? "";
    } else {
      key = this.raw.trim();
    }
    if (!key) {
      throw new CpaWebError(
        "The CPA API key is empty. Set config.apiKey.",
      );
    }
    this.cached = key;
    return key;
  }
}

function withTimeout(parent, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  const onAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) onAbort();
    else parent.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

function clip(value, max) {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function responseSources(item, add) {
  const action = item?.action ?? {};
  for (const source of Array.isArray(action.sources) ? action.sources : []) {
    add(source?.url, source?.title);
  }
  add(action.url);
}

function extractOutput(data, maxResults) {
  const outputs = Array.isArray(data?.output) ? data.output : [];
  const textParts = [];
  const sources = [];
  const seen = new Set();

  const add = (url, title) => {
    if (typeof url !== "string" || !url || seen.has(url)) return;
    seen.add(url);
    const source = { url };
    if (typeof title === "string" && title.trim()) source.title = title.trim();
    sources.push(source);
  };

  for (const item of outputs) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "message") {
      for (const content of Array.isArray(item.content) ? item.content : []) {
        if (typeof content?.text === "string") textParts.push(content.text);
        for (const annotation of Array.isArray(content?.annotations)
          ? content.annotations
          : []) {
          add(annotation?.url, annotation?.title);
        }
      }
    } else if (item.type === "web_search_call") {
      responseSources(item, add);
    }
  }

  let limited = sources;
  let truncated = false;
  if (
    Number.isFinite(maxResults) &&
    maxResults > 0 &&
    sources.length > maxResults
  ) {
    limited = sources.slice(0, maxResults);
    truncated = true;
  }

  return {
    text: textParts.join("\n").trim(),
    sources: limited,
    truncated,
  };
}

async function postResponses(config, resolver, prompt, signal, timeoutMs) {
  if (!config.endpoint) {
    throw new CpaWebError("The CPA endpoint is empty.");
  }
  if (!config.model) {
    throw new CpaWebError("The CPA model is empty.");
  }
  const apiKey = resolver.resolve();
  const timeout = withTimeout(signal, timeoutMs);
  try {
    const response = await fetch(`${config.endpoint}/responses`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        input: prompt,
        tools: [{ type: "web_search_preview" }],
        ...(config.reasoningEffort
          ? { reasoning: { effort: config.reasoningEffort } }
          : {}),
      }),
      signal: timeout.signal,
    });
    const bodyText = await response.text();
    if (!response.ok) {
      throw new CpaWebError(
        `CPA API HTTP ${response.status}: ${clip(bodyText, 400)}`,
      );
    }
    try {
      return JSON.parse(bodyText);
    } catch {
      throw new CpaWebError("CPA API returned a non-JSON response.");
    }
  } catch (error) {
    if (error instanceof CpaWebError) throw error;
    throw new CpaWebError(
      `CPA API request failed: ${error?.message ?? String(error)}`,
      "WEB_PROVIDER_ERROR",
      { cause: error },
    );
  } finally {
    timeout.dispose();
  }
}

export class CpaSearchProvider {
  constructor(id, config, resolver) {
    this.id = id;
    this.config = config;
    this.resolver = resolver;
    this.title = "CPA Search";
    this.description = {
      en: "Searches the web through an OpenAI-compatible Responses endpoint with web_search_preview and returns answers with sources. Each search uses one model request.",
      zh: "通过 OpenAI 兼容的 Responses 接口和 web_search_preview 搜索网页，返回带来源的答案；每次搜索消耗一次模型请求。",
    };
  }

  available() {
    return Boolean(this.config.endpoint) && this.resolver.configured();
  }

  async ready() {
    return this.available();
  }

  async search(request, signal) {
    const query = String(request?.query ?? "").trim();
    if (!query) throw new CpaWebError("Missing search query.");
    const prompt =
      "Use web search to research the following query, then answer concisely " +
      "with citations. Do not answer from memory.\n\nQuery: " +
      query;
    const data = await postResponses(
      this.config,
      this.resolver,
      prompt,
      signal,
      this.config.searchTimeoutMs,
    );
    const { text, sources, truncated } = extractOutput(data, request?.maxResults);
    return {
      content: text || "CPA search returned no answer text.",
      sources,
      truncated,
    };
  }
}

const MAX_URL_LENGTH = 2_000;
const MAX_REDIRECTS = 10;
const INLINE_CONTEXT_PERCENT = 0.03;
const CHARS_PER_TOKEN = 4;
const MEDIA_DIR = "dsh-cpa-fetch";
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

const REQUEST_HEADERS = {
  "User-Agent": "Mozilla/5.0 (compatible; dsh-agent/1.0)",
  Accept:
    "text/markdown,text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

function validateUrl(raw) {
  const value = String(raw ?? "").trim();
  if (value.length > MAX_URL_LENGTH) {
    throw new CpaWebError(
      "URL is longer than " + MAX_URL_LENGTH + " characters.",
      "WEB_URL_TOO_LONG",
    );
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new CpaWebError("Invalid URL: " + String(raw), "WEB_INVALID_URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CpaWebError(
      "Only http(s) URLs are supported: " + String(raw),
      "WEB_UNSUPPORTED_SCHEME",
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new CpaWebError(
      "URLs with embedded credentials are rejected: " + String(raw),
      "WEB_CREDENTIALS_IN_URL",
    );
  }
  return parsed;
}

function isLocalHost(hostname) {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

function upgradeToHttps(url) {
  if (url.protocol !== "http:" || isLocalHost(url.hostname)) return url;
  const upgraded = new URL(url.toString());
  upgraded.protocol = "https:";
  return upgraded;
}

function sameSite(a, b) {
  const host = (url) => url.hostname.toLowerCase().replace(/\.$/, "");
  const left = host(a);
  const right = host(b);
  return (
    left === right || left.endsWith("." + right) || right.endsWith("." + left)
  );
}

function isHtmlType(contentType) {
  return (
    contentType.includes("text/html") ||
    contentType.includes("application/xhtml+xml")
  );
}

function isTextType(contentType) {
  return (
    contentType === "" ||
    contentType.startsWith("text/") ||
    contentType.includes("json") ||
    contentType.includes("xml") ||
    contentType.includes("javascript") ||
    contentType.includes("application/x-yaml")
  );
}

function isPdfType(contentType) {
  return contentType.includes("application/pdf");
}

function isImageType(contentType) {
  return contentType.startsWith("image/");
}

function isVideoType(contentType) {
  return contentType.startsWith("video/");
}

function isBinaryType(contentType) {
  if (contentType === "") return false;
  if (isTextType(contentType)) return false;
  return (
    contentType.startsWith("application/") ||
    contentType.startsWith("font/") ||
    contentType.startsWith("audio/") ||
    contentType.startsWith("multipart/")
  );
}

function mediaMatches(contentType, body) {
  const head = Buffer.from(body.subarray(0, 12));
  if (isPdfType(contentType)) return head.subarray(0, 5).toString("latin1") === "%PDF-";
  if (contentType.includes("image/png")) return head[0] === 0x89 && head[1] === 0x50;
  if (contentType.includes("image/jpeg")) return head[0] === 0xff && head[1] === 0xd8;
  if (contentType.includes("image/gif")) return head.subarray(0, 3).toString("latin1") === "GIF";
  if (contentType.includes("image/webp")) return head.subarray(8, 12).toString("latin1") === "WEBP";
  return true;
}

function mediaExtension(contentType) {
  if (isPdfType(contentType)) return ".pdf";
  if (contentType.includes("image/png")) return ".png";
  if (contentType.includes("image/jpeg")) return ".jpg";
  if (contentType.includes("image/gif")) return ".gif";
  if (contentType.includes("image/webp")) return ".webp";
  if (contentType.includes("image/svg")) return ".svg";
  if (contentType.includes("video/mp4")) return ".mp4";
  if (contentType.includes("video/webm")) return ".webm";
  if (contentType.includes("video/quicktime")) return ".mov";
  return ".bin";
}

/**
 * Keep the spill directory bounded: drop files past the TTL, then the oldest
 * ones past the count cap. Runs before every write and once per process, so
 * an artifact survives as long as a caller might still page through it and
 * never accumulates without limit.
 */
async function pruneSpillDirectory(directory, ttlMs, maxFiles) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  const kept = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(directory, entry.name);
    try {
      const info = await stat(path);
      if (Date.now() - info.mtimeMs > ttlMs) {
        await rm(path, { force: true });
        continue;
      }
      kept.push({ path, mtime: info.mtimeMs });
    } catch {}
  }
  kept.sort((left, right) => left.mtime - right.mtime);
  while (kept.length > maxFiles) {
    const drop = kept.shift();
    try {
      await rm(drop.path, { force: true });
    } catch {}
  }
}

async function saveArtifact(markdown, finalUrl, config) {
  const directory = join(tmpdir(), MEDIA_DIR, "pages");
  await mkdir(directory, { recursive: true });
  const stem = (basename(new URL(finalUrl).pathname) || "page")
    .replace(/[^\w.-]+/g, "_")
    .slice(0, 60);
  const path = join(directory, Date.now().toString(36) + "-" + stem + ".md");
  await writeFile(path, markdown);
  await pruneSpillDirectory(directory, config.artifactTtlMs, config.artifactMaxFiles);
  return path;
}

/**
 * Cut to the inline budget and point the caller at the saved copy: the
 * generic read tool pages through it with offset and limit, so a long page
 * never needs a bespoke reader.
 */
function withArtifactFooter(text, budget, path) {
  let preview = budget;
  let footer = "";
  for (let pass = 0; pass < 3; pass += 1) {
    footer =
      "\n\n[web_fetch content truncated: showing first " + preview + " of " +
      text.length + " chars. Full content saved to: " + path +
      ". Use the read tool with offset and limit to read it in chunks.]";
    const next = Math.max(0, budget - footer.length);
    if (next === preview) break;
    preview = next;
  }
  return text.slice(0, preview) + footer;
}

async function saveMedia(body, contentType, finalUrl, config) {
  const directory = join(tmpdir(), MEDIA_DIR);
  await mkdir(directory, { recursive: true });
  const parsed = new URL(finalUrl);
  const stem = (basename(parsed.pathname) || "download").replace(/[^\w.-]+/g, "_");
  const name = Date.now().toString(36) + "-" + stem + mediaExtension(contentType);
  const path = join(directory, name);
  await writeFile(path, body);
  await pruneSpillDirectory(directory, config.artifactTtlMs, config.artifactMaxFiles);
  return path;
}

const BOILERPLATE_PATTERNS = [
  /<nav\b[^>]*>[\s\S]*?<\/nav>/gi,
  /<header\b[^>]*>[\s\S]*?<\/header>/gi,
  /<footer\b[^>]*>[\s\S]*?<\/footer>/gi,
  /<[a-z][\w-]*\b[^>]*\b(?:class|id)="[^"]*(?:cookie|sidebar|advert|breadcrumb)[^"]*"[^>]*>[\s\S]*?<\/[a-z][\w-]*>/gi,
];

function stripBoilerplate(html) {
  let cleaned = html;
  for (const pattern of BOILERPLATE_PATTERNS) {
    cleaned = cleaned.replace(pattern, " ");
  }
  return cleaned;
}

function inlineBudget(config) {
  const fromContext = Math.floor(
    config.contextWindowTokens * CHARS_PER_TOKEN * INLINE_CONTEXT_PERCENT,
  );
  return Math.min(fromContext, config.maxChars);
}
export class CpaFetchProvider {
  constructor(id, config, resolver) {
    this.id = id;
    this.config = config;
    this.resolver = resolver;
    this.title = "CPA Fetch";
    this.description = {
      en: "Fetches a URL over HTTP(S) and returns its content as Markdown, with the redirect policy, size limits, and caching of the reference implementation.",
      zh: "通过 HTTP(S) 抓取 URL 并返回 Markdown；重定向策略、大小限制与缓存与参考实现一致。",
    };
    this.cache = new FetchCache({
      ttlMs: config.fetchCacheTtlMs,
      maxEntries: config.fetchCacheMaxEntries,
    });
    void pruneSpillDirectory(
      join(tmpdir(), MEDIA_DIR),
      config.artifactTtlMs,
      config.artifactMaxFiles,
    );
    void pruneSpillDirectory(
      join(tmpdir(), MEDIA_DIR, "pages"),
      config.artifactTtlMs,
      config.artifactMaxFiles,
    );
  }

  available() {
    return Boolean(this.config.endpoint) && this.resolver.configured();
  }

  async ready() {
    return this.available();
  }

  /**
   * @param request - the provider request, carrying one URL.
   * @param signal - caller cancellation.
   * @returns markdown, or a pointer to saved media, for the fetched page.
   */
  async fetch(request, signal) {
    const target = upgradeToHttps(validateUrl(request?.url));
    const key = target.toString();

    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    const timeout = withTimeout(signal, this.config.fetchTimeoutMs);
    let fetched;
    try {
      fetched = await this.fetchWithRedirects(target, timeout.signal);
    } finally {
      timeout.dispose();
    }

    if (fetched.redirect !== undefined) {
      return {
        url: key,
        statusCode: 302,
        body: { kind: "text", content: fetched.redirect },
        truncated: false,
      };
    }

    const { body, contentType, finalUrl, statusCode } = fetched;
    const payload = await this.toPayload(body, contentType, finalUrl);
    const result = {
      url: finalUrl,
      statusCode,
      body: { kind: "text", content: payload.content },
      truncated: payload.truncated,
    };
    this.cache.set(key, result);
    return result;
  }

  /**
   * Follow redirects by hand: same-site hops are followed, a hop that leaves
   * the site is reported back instead of chased, so a link shortener cannot
   * move a fetch somewhere the caller never named.
   * @param target - validated, https-upgraded URL.
   * @param signal - request cancellation.
   */
  async fetchWithRedirects(target, signal) {
    let current = target;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await fetch(current, {
        redirect: "manual",
        headers: REQUEST_HEADERS,
        signal,
      });
      const location = response.headers.get("location");
      if (!REDIRECT_STATUS.has(response.status) || location === null) {
        const body = new Uint8Array(await response.arrayBuffer());
        if (body.byteLength > this.config.maxBytes) {
          throw new CpaWebError(
            "Response is larger than " + this.config.maxBytes + " bytes.",
            "WEB_RESPONSE_TOO_LARGE",
          );
        }
        return {
          body,
          contentType: (response.headers.get("content-type") ?? "").toLowerCase(),
          finalUrl: current.toString(),
          statusCode: response.status,
        };
      }

      let next;
      try {
        next = new URL(location, current);
      } catch {
        throw new CpaWebError(
          target + " returned an unparseable Location header.",
          "WEB_INVALID_REDIRECT",
        );
      }
      try {
        await response.body?.cancel();
      } catch {}
      if (!sameSite(current, next)) {
        return {
          redirect:
            "Cross-site redirect: " + current.hostname + " sends this URL to " +
            next.toString() + ". Fetch that URL directly if you need it.",
        };
      }
      current = upgradeToHttps(next);
    }
    throw new CpaWebError(
      target + " exceeded " + MAX_REDIRECTS + " redirects.",
      "WEB_TOO_MANY_REDIRECTS",
    );
  }

  /**
   * Turn raw bytes into the string the model sees.
   * @param body - response bytes.
   * @param contentType - lowercased Content-Type.
   * @param finalUrl - URL the bytes came from.
   */
  async toPayload(body, contentType, finalUrl) {
    const charset = /charset\s*=\s*"?([^";]+)/i.exec(contentType)?.[1]?.trim() || "utf-8";
    const decode = () => {
      try {
        return new TextDecoder(charset, { fatal: false }).decode(body);
      } catch {
        return new TextDecoder("utf-8", { fatal: false }).decode(body);
      }
    };

    if (isPdfType(contentType) || isImageType(contentType) || isVideoType(contentType)) {
      if (!mediaMatches(contentType, body)) {
        throw new CpaWebError(
          "The body of " + finalUrl + " is not " + contentType + ".",
          "WEB_CONTENT_TYPE_MISMATCH",
        );
      }
      const path = await saveMedia(body, contentType, finalUrl, this.config);
      return {
        content:
          "Saved " + (contentType.split(";")[0] || "binary") + " (" + body.byteLength + " bytes) to " + path +
          ". Read it with the file read tool.",
        truncated: false,
      };
    }

    if (isBinaryType(contentType)) {
      throw new CpaWebError(
        "Unsupported content type \"" + contentType + "\" for " + finalUrl + ".",
        "WEB_UNSUPPORTED_CONTENT_TYPE",
      );
    }

    let text;
    if (isHtmlType(contentType)) {
      text = htmlToMarkdown(stripBoilerplate(decode()));
    } else if (isTextType(contentType)) {
      text = decode();
    } else {
      throw new CpaWebError(
        "Unsupported content type \"" + contentType + "\" for " + finalUrl + ".",
        "WEB_UNSUPPORTED_CONTENT_TYPE",
      );
    }

    const stripped = stripBase64DataUris(text).trim();
    const budget = inlineBudget(this.config);
    if (stripped.length <= budget) {
      return { content: stripped, truncated: false };
    }
    const savedAt = await saveArtifact(stripped, finalUrl, this.config).catch(
      () => "",
    );
    if (savedAt === "") {
      return {
        content:
          stripped.slice(0, budget) +
          "\n\n[web_fetch content truncated: showing first " + budget +
          " of " + stripped.length + " chars]",
        truncated: true,
      };
    }
    return {
      content: withArtifactFooter(stripped, budget, savedAt),
      truncated: true,
    };
  }
}

export const name = "@douglarek/dsh-cpa-search-provider";
export const inject = ["web"];

export function apply(ctx, input) {
  const config = normalizeConfig(input);
  const resolver = new ApiKeyResolver(config.apiKey);

  ctx.effect(() => {
    const disposeSearch = ctx.web.registerSearchProvider(
      new CpaSearchProvider(config.searchProviderId, config, resolver),
    );
    const disposeFetch = ctx.web.registerFetchProvider(
      new CpaFetchProvider(config.fetchProviderId, config, resolver),
    );
    return () => {
      disposeFetch();
      disposeSearch();
    };
  }, `${name}: providers`);
}
