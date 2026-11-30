/**
 * Host half of the built-in browser bridge.
 *
 * The provider runs in a plain Node child process of the desktop shell, so a
 * render job travels to the app's own renderer over a long-poll route and the
 * extracted text travels back over the result route.
 */

const DEFAULT_RENDER_TIMEOUT_MS = 25_000;
const DEFAULT_POLL_TIMEOUT_MS = 20_000;
const CLIENT_STALE_MS = 30_000;
const MAX_QUEUE = 4;

export class BrowserBridge {
  constructor() {
    this.pending = new Map();
    this.waiters = new Set();
    this.queue = [];
    this.lastSeen = 0;
    this.sequence = 0;
  }

  get connected() {
    return (
      this.waiters.size > 0 ||
      this.pending.size > 0 ||
      Date.now() - this.lastSeen < CLIENT_STALE_MS
    );
  }

  /** Long-poll: resolve with the next job, or null on timeout/abort. */
  take(waitMs = DEFAULT_POLL_TIMEOUT_MS, signal) {
    this.lastSeen = Date.now();
    for (;;) {
      const queued = this.queue.shift();
      if (queued === undefined) break;
      if (this.pending.has(queued.payload.id)) return Promise.resolve(queued.payload);
    }
    return new Promise((resolve) => {
      const finish = (payload) => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        signal?.removeEventListener?.("abort", onAbort);
        resolve(payload);
      };
      const waiter = (payload) => finish(payload);
      const onAbort = () => finish(null);
      const timer = setTimeout(() => finish(null), Math.max(0, waitMs));
      if (signal?.aborted) {
        finish(null);
        return;
      }
      this.waiters.add(waiter);
      signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  }

  /** Deliver a renderer result to the waiting render() call. */
  settle(result) {
    const id = typeof result?.id === "string" ? result.id : "";
    const pending = this.pending.get(id);
    if (pending === undefined) return false;
    this.pending.delete(id);
    this.lastSeen = Date.now();
    pending.finish(result);
    return true;
  }

  /** Ask the renderer half to render url; resolves with its extracted text. */
  render(url, { signal, timeoutMs = DEFAULT_RENDER_TIMEOUT_MS } = {}) {
    if (!this.connected) {
      return Promise.reject(new Error("No DSH desktop client is polling for browser jobs."));
    }
    if (this.queue.length >= MAX_QUEUE) {
      return Promise.reject(new Error("The browser job queue is full."));
    }
    const id = `job-${++this.sequence}-${Date.now()}`;
    const payload = { id, url, timeoutMs };

    return new Promise((resolve, reject) => {
      const finish = (result) => {
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
        if (result?.ok) {
          resolve({
            title: typeof result.title === "string" ? result.title : "",
            text: String(result.text ?? ""),
            url: typeof result.url === "string" && result.url ? result.url : url,
          });
          return;
        }
        const error = new Error(String(result?.error ?? "The browser job failed."));
        error.code = typeof result?.code === "string" ? result.code : "WEB_BROWSER_FAILED";
        reject(error);
      };
      const onAbort = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        const error = new Error("The browser job was aborted.");
        error.code = "WEB_BROWSER_ABORTED";
        reject(error);
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener?.("abort", onAbort);
        const error = new Error(`The browser job timed out after ${timeoutMs}ms.`);
        error.code = "WEB_BROWSER_TIMEOUT";
        reject(error);
      }, timeoutMs + 2_000);

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener?.("abort", onAbort, { once: true });
      this.pending.set(id, { finish });

      const waiter = this.waiters.values().next();
      if (!waiter.done) {
        waiter.value(payload);
        return;
      }
      this.queue.push({ payload });
    });
  }

  dispose() {
    for (const [, pending] of this.pending) {
      pending.finish({ ok: false, error: "The provider was disposed." });
    }
    this.pending.clear();
    this.queue.length = 0;
    for (const waiter of [...this.waiters]) waiter(null);
    this.waiters.clear();
  }
}
