# @douglarek/dsh-cpa-search-provider

A CPA Responses web search and fetch provider for DeepSeek Harness.

- `cpa-search` calls an OpenAI-compatible `/responses` endpoint with `web_search_preview` and returns the model answer plus grounded sources.
- `cpa-fetch` fetches a URL over HTTP(S) and returns **Markdown**: HTML is cleaned and converted, redirects are followed only within the same site, and responses are bounded by byte and character budgets.
- `web_read` reads long pages one bounded section at a time: the first call caches the converted page, later calls return a section or a character window.
- No npm runtime dependencies: Node.js built-ins only, plus the harness-provided `@deepseek-ai/dsh-tools` for `web_read`.

The bundle registers two providers and one tool; it does **not** bundle an endpoint, a credential, or a provider selection.

## Install

```text
github:douglarek/dsh-cpa-search-provider
```

After installation, configure `endpoint` and `apiKey` in your private profile patch (see below), then select `cpa-search` and `cpa-fetch` in **Plugins → Built-in plugin settings → Web search and fetch**, or pin them with a `web` override.

## Plugin index

This plugin is listed in [dsh-plugin-index](https://github.com/douglarek/dsh-plugin-index).

Index URL:

```text
https://raw.githubusercontent.com/douglarek/dsh-plugin-index/main/index.json
```

Every `package.json` version bump must add the matching version and release commit to the index. The `Plugin index` GitHub Actions check fails a version-changing push until the index lists that exact version at that commit. See [RELEASING.md](RELEASING.md).

## Configuration

Add this to your private `cordis.patch.yml` (replace the placeholders locally; do not commit the real values to a public repository):

```yaml
- id: web-search-cpa
  name: "@douglarek/dsh-cpa-search-provider"
  config:
    endpoint: https://your-endpoint.example/v1
    model: your-responses-model
    reasoningEffort: low
    apiKey: $YOUR_API_KEY
    searchProviderId: cpa-search
    fetchProviderId: cpa-fetch
    searchTimeoutMs: 60000
    fetchTimeoutMs: 60000
```

To pin the built-in web tools to this provider:

```yaml
- id: web
  name: '@deepseek-ai/dsh-web'
  config:
    searchProvider: cpa-search
    fetchProvider: cpa-fetch
```

| Field | Default | Description |
| --- | --- | --- |
| `endpoint` | *(required)* | OpenAI-compatible Responses API root |
| `model` | `gpt-6-luna` | Model used for search |
| `reasoningEffort` | `low` | Responses API reasoning effort; empty omits the field |
| `apiKey` | *(required)* | Literal key, `$ENV`, or `!command` resolved lazily |
| `searchProviderId` | `cpa-search` | Search provider id registered with `ctx.web` |
| `fetchProviderId` | `cpa-fetch` | Fetch provider id registered with `ctx.web` |
| `searchTimeoutMs` | `60000` | Search timeout |
| `fetchTimeoutMs` | `60000` | Timeout for one fetch, including redirects |
| `maxChars` | `100000` | Largest Markdown body returned inline |
| `maxBytes` | `10000000` | Largest response body accepted |
| `contextWindowTokens` | `200000` | Model window used to derive the inline budget (3% of it) |
| `fetchCacheTtlMs` | `900000` | How long a completed fetch stays cached; `0` disables the cache |
| `fetchCacheMaxEntries` | `128` | Maximum cached fetches |

The provider is unavailable until both `endpoint` and `apiKey` are configured. The `!` command in `apiKey` is executed lazily on the first request; `available()` never starts a subprocess.

## How it works

`cpa-search` sends the query to `/responses` with `tools: [{ type: "web_search_preview" }]`. It extracts the final `message` text and any `web_search_call.action.sources` or citation annotations, then returns them through the DSH search-provider contract.

`cpa-fetch` runs one request pipeline:

1. **Validate.** `http(s)` only, at most 2000 characters, no embedded credentials; `http://` is upgraded to `https://` except for explicit loopback hosts.
2. **Cache.** A completed fetch is answered from memory for `fetchCacheTtlMs`. Truncated bodies and error statuses are never cached.
3. **Request.** `Accept` lists `text/markdown` first, so documentation sites that serve Markdown skip conversion entirely. The user agent is `Mozilla/5.0 (compatible; dsh-agent/1.0)`.
4. **Redirect.** Followed by hand, up to 10 hops. A hop that leaves the site — different host, and neither a parent nor a child of it — is reported to the caller as `Cross-site redirect: <from> sends this URL to <to>` instead of being chased.
5. **Dispatch.** `text/html` is cleaned (boilerplate `nav`/`header`/`footer` and cookie/sidebar/advert containers removed), converted to Markdown, and stripped of inline base64 data URIs. Other text types pass through. PDF, image, and video bodies are written to `<tmpdir>/dsh-cpa-fetch/` and reported as a path to read. Other binary types are rejected.
6. **Bound.** The inline budget is the smaller of `maxChars` and 3% of `contextWindowTokens`; a longer body is cut and ends with `[web_fetch content truncated: showing first N of M chars]`.

## Error codes

| Code | Meaning |
| --- | --- |
| `WEB_INVALID_URL` | The URL does not parse |
| `WEB_UNSUPPORTED_SCHEME` | Not `http`/`https` |
| `WEB_URL_TOO_LONG` | Longer than 2000 characters |
| `WEB_CREDENTIALS_IN_URL` | The URL embeds a username or password |
| `WEB_INVALID_REDIRECT` | An unparseable `Location` header |
| `WEB_TOO_MANY_REDIRECTS` | More than 10 hops |
| `WEB_RESPONSE_TOO_LARGE` | Body exceeds `maxBytes` |
| `WEB_CONTENT_TYPE_MISMATCH` | Media body does not match its declared type |
| `WEB_UNSUPPORTED_CONTENT_TYPE` | A binary type the provider will not decode |

## Reading long pages (`web_read`)

`web_read` splits a fetched page into sections and returns only the window you ask for:

| Call | Returns |
| --- | --- |
| `web_read(url)` | Title, size, and the section outline |
| `web_read(url, section=2)` | That section, up to `defaultLimit` characters |
| `web_read(url, section=2, offset=1200)` | The rest of a section |
| `web_read(url, offset=4000, limit=800)` | An arbitrary character window |

The page is fetched, converted, and cached once per URL (`cacheTtlMs`, `cacheMaxPages`), so reading a long article in sections costs one request. Sections come from Markdown headings; a page without headings is cut into `defaultLimit`-sized parts at paragraph boundaries, so it still has an outline. The conversion keeps headings, paragraphs, lists, links, code, and tables, and drops images, media, and scripts.

The tool is registered by the `web-read-cpa` row of this bundle's `cordis.patch.yml`:

| Field | Default | Description |
| --- | --- | --- |
| `defaultLimit` | `6000` | Characters returned per call when `limit` is omitted |
| `maxLimit` | `20000` | Largest accepted `limit` |
| `minLimit` | `500` | Smallest accepted `limit` |
| `cacheTtlMs` | `600000` | How long a fetched page stays cached |
| `cacheMaxPages` | `16` | Maximum cached pages |

`limit` is clamped to `minLimit`–`maxLimit`, so a smaller request still returns `minLimit` characters.

## Limitations

1. **Search is model-mediated.** Every `cpa-search` call is one model request. The answer may be summarized rather than a raw result list; sources depend on what the provider returns.
2. **No browser, so no anti-bot path.** Verification interstitials, cookie walls, and client-rendered pages come back as whatever HTML the server sent; the provider does not run JavaScript.
3. **Requires `/responses` + `web_search_preview` support.** Verify both when changing the endpoint or model.
4. **Requires an API key.** Provide it through the private profile configuration; do not commit it.
5. **Source coverage varies.** Some models return `web_search_call` entries without populated `action.sources`; the built-in tool can still show the answer, but there may be no citation URLs.

## License

MIT
