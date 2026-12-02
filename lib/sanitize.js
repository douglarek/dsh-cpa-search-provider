/**
 * Token-bomb defence for fetched text.
 *
 * Data URIs carrying inline base64 (images, fonts, tiny videos) are the
 * single largest source of useless bytes in fetched pages: one 200 KB image
 * becomes ~270 KB of characters that no reader wants. Replace the payload
 * with its length; keep the header so the surrounding markup still parses.
 */

const PAYLOAD_END = /[^A-Za-z0-9+/=\s]/g;
const MIN_PAYLOAD_CHARS = 64;
const MAX_HEADER_CHARS = 120;

/**
 * @param text - decoded page text (HTML or plain text).
 * @returns the same text with oversized base64 data-URI payloads elided.
 */
export function stripBase64DataUris(text) {
  if (typeof text !== "string" || !text.includes("data:")) return text;
  const parts = [];
  let copiedTo = 0;
  let scanFrom = 0;

  for (;;) {
    const at = text.indexOf("data:", scanFrom);
    if (at < 0) break;
    const before = at === 0 ? "" : text[at - 1];
    if (/[A-Za-z0-9]/.test(before)) {
      scanFrom = at + 5;
      continue;
    }
    const comma = text.indexOf(",", at);
    if (comma < 0 || comma - at > MAX_HEADER_CHARS) {
      scanFrom = at + 5;
      continue;
    }
    if (!/;base64,$/i.test(text.slice(at, comma + 1))) {
      scanFrom = at + 5;
      continue;
    }
    PAYLOAD_END.lastIndex = comma + 1;
    const stop = PAYLOAD_END.exec(text);
    const end = stop === null ? text.length : stop.index;
    const payloadChars = end - comma - 1;
    if (payloadChars < MIN_PAYLOAD_CHARS) {
      scanFrom = at + 5;
      continue;
    }
    parts.push(text.slice(copiedTo, comma + 1));
    parts.push("[base64 omitted: " + payloadChars + " chars]");
    copiedTo = end;
    scanFrom = end;
  }

  if (copiedTo === 0) return text;
  parts.push(text.slice(copiedTo));
  return parts.join("");
}
