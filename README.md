# @douglarek/dsh-cpa-search-provider

A CPA Responses web search and fetch provider for DeepSeek Harness.

- `cpa-search` calls an OpenAI-compatible `/responses` endpoint with `web_search_preview` and returns the model answer plus grounded sources.
- `cpa-fetch` fetches static pages directly over HTTP(S); a verification interstitial, an empty body, or a read failure moves on to the DSH desktop client's built-in browser (an isolated `<webview>` guest), then to model-mediated reading.
- `web_read` reads long pages as Markdown one bounded section at a time: the first call caches the converted page, later calls return a section or a character window, so a long page never lands in the context at once.
- Ships a client half (`client.js`) that only activates in the DSH desktop app; without it the provider degrades to the HTTP and model paths.
- No npm runtime dependencies: the providers use Node.js built-ins, and `web_read` imports only the harness-provided `@deepseek-ai/dsh-tools`.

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
    fetchTimeoutMs: 30000
    readFallback: true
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
| `model` | `gpt-6-luna` | Model used for search and model-mediated reading |
| `reasoningEffort` | `low` | Responses API reasoning effort; empty omits the field |
| `apiKey` | *(required)* | Literal key, `$ENV`, or `!command` resolved lazily |
| `searchProviderId` | `cpa-search` | Search provider id registered with `ctx.web` |
| `fetchProviderId` | `cpa-fetch` | Fetch provider id registered with `ctx.web` |
| `searchTimeoutMs` | `60000` | Search timeout |
| `fetchTimeoutMs` | `30000` | Fetch/model-read timeout |
| `maxChars` | `200000` | Character cap for returned content |
| `maxBytes` | `5000000` | Byte cap for fetched responses |
| `readHintChars` | `10000` | Converted-page size above which `web_fetch` adds a `web_read` hint; `0` disables it |
| `readFallback` | `true` | Fall back to model reading when direct fetch fails or returns no useful body |

The provider is unavailable until both `endpoint` and `apiKey` are configured. The `!` command in `apiKey` is executed lazily on the first request; `available()` never starts a subprocess.

## How it works

`cpa-search` sends the query to `/responses` with `tools: [{ type: "web_search_preview" }]`. It extracts the final `message` text and any `web_search_call.action.sources` or citation annotations, then returns them through the DSH search-provider contract.

`cpa-fetch` first performs a direct `fetch()` with a desktop Windows Chrome User-Agent, follows redirects, and decodes the response. That UA is not decoration: `mp.weixin.qq.com` answers a Linux desktop UA with its verification interstitial and serves the article to a Windows one. HTML then loses comments and `script`/`style`/`noscript`/`template`/`svg`/`canvas`/`iframe`/`object`/`embed` subtrees, and inline `visibility: hidden` declarations are removed because article pages ship the body hidden and reveal it from JavaScript; without those steps the size caps and the HTML-to-markdown renderer would both discard the article. If the body is empty or effectively unreadable, it calls the model with the page URL and a “read this page” prompt, then returns the extracted text as a successful fetch result. A page whose converted text exceeds `readHintChars` opens with a one-line hint pointing at `web_read`.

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

## Built-in browser fallback

The provider runs in a plain Node child process of the desktop shell and cannot reach its Electron objects, so the render travels through the app's own renderer instead: the client half long-polls `/api/cpa-fetch/browser/task`, opens `window.dshDesktop.browser.acquire("cpa-fetch")`, attaches a hidden `<webview>` (offscreen, 1280x900) in that lease's partition, navigates, reads the DOM with `executeJavaScript`, and posts the text back to `/api/cpa-fetch/browser/result`.

- No system browser is spawned and no third-party renderer is contacted; the page renders in the app's own Chromium.
- The guest uses its own partition (`dsh-sidebar-browser-<uuid>` keyed by the `cpa-fetch` workspace id), so the user's sidebar tabs and cookies are untouched.
- Each job is one lease; the webview is removed and the lease released in `finally`, and the host aborts the job when the caller's signal aborts.
- Only `http:`/`https:` navigation is possible (the shell's `allowedNavigation` rejects credentials and its own origin), and the job is rejected when the render lands on `/mp/wappoc_appmsgcaptcha`.
- With no polling client (plain browser GUI, headless host), `fetch()` fails fast with `WEB_BLOCKED_INTERSTITIAL` instead of waiting.

## Limitations

1. **Search is model-mediated.** Every `cpa-search` call is one model request. The answer may be summarized rather than a raw result list; sources depend on what the provider returns.
2. **Fetch falls back to the model.** Static pages use a normal HTTP request; JS/login-walled pages may use the model-read fallback, which is another model request.
3. **Requires `/responses` + `web_search_preview` support.** Verify both when changing the endpoint or model.
4. **Requires an API key.** Provide it through the private profile configuration; do not commit it.
5. **Source coverage varies.** Some models return `web_search_call` entries without populated `action.sources`; the built-in tool can still show the answer, but there may be no citation URLs.

## License

MIT
