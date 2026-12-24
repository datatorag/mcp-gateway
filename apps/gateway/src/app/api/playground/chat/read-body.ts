/**
 * Reads a chat turn's body, bounded.
 *
 * The client posts the whole conversation on every turn, and the run's token
 * ceiling acts only from the second model call on, so without a bound here
 * the first call is sent at whatever size was posted. Read as a stream and
 * stopped at the limit, because a declared length can be missing or wrong.
 */

/** The largest conversation one turn may post, in bytes. Around a quarter of
 * a million tokens, which is more than a whole run's token ceiling. */
export const MAX_CHAT_BODY_BYTES = 1024 * 1024;

/** The most messages one turn may post. Far past any conversation held by
 * hand; it bounds what a body of tiny messages makes the runtime merge. */
export const MAX_CHAT_MESSAGES = 1_000;

/** The parsed JSON, null when it is not JSON, or that it was too large. */
export async function readChatBody(request: Request): Promise<{ tooLarge: true } | { tooLarge: false; body: unknown }> {
  if (Number(request.headers.get("content-length")) > MAX_CHAT_BODY_BYTES) return { tooLarge: true };
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = request.body?.getReader();
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_CHAT_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return { tooLarge: true };
      }
      chunks.push(value);
    }
    return { tooLarge: false, body: JSON.parse(Buffer.concat(chunks, total).toString("utf8")) };
  } catch {
    return { tooLarge: false, body: null };
  }
}
