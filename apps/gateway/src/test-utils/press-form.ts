import { waitForEvent, type Chrome } from "./headless-chrome";

/** Opens `url` in a real browser and presses the button of the page's first
 * POST form. Answers what the browser put on the wire and what came back:
 * the Origin it sent, the POST's status, and where it was sent on to. */
export async function pressForm(
  chrome: Chrome,
  url: string,
  { waitMs }: { waitMs: number }
): Promise<{ origin: string | undefined; status: number; to: string | null }> {
  const page = await chrome.newPage();
  try {
    await chrome.send("Page.navigate", { url }, page);
    await waitForEvent(chrome, page, (evs) => evs.find((e) => e.method === "Page.loadEventFired"), waitMs);
    const clicked = await chrome.send(
      "Runtime.evaluate",
      { expression: `(() => { const b = document.querySelector('form[method="post"] button'); if (!b) return false; b.click(); return true; })()` },
      page
    );
    if ((clicked.result as { value: unknown }).value !== true) throw new Error("the page has no form to press");

    // The POST's own request id, then its outcome: a redirect is reported as
    // the next request under the same id, carrying the response it followed.
    const post = await waitForEvent(chrome, page, (evs) =>
      evs.find((e) => e.method === "Network.requestWillBeSent" && (e.params.request as { method: string }).method === "POST"),
      waitMs
    );
    const requestId = post.params.requestId;
    const outcome = await waitForEvent(chrome, page, (evs) => {
      const hop = evs.find((e) => e.method === "Network.requestWillBeSent" && e.params.requestId === requestId && e.params.redirectResponse);
      if (hop) return { status: (hop.params.redirectResponse as { status: number }).status, to: (hop.params.request as { url: string }).url };
      const answered = evs.find((e) => e.method === "Network.responseReceived" && e.params.requestId === requestId);
      if (answered) return { status: (answered.params.response as { status: number }).status, to: null };
      return undefined;
    }, waitMs);
    // What went on the wire, as the browser actually sent it.
    const sent = await waitForEvent(chrome, page, (evs) =>
      evs.find((e) => e.method === "Network.requestWillBeSentExtraInfo" && e.params.requestId === requestId),
      waitMs
    );
    const headers = sent.params.headers as Record<string, string>;
    return { origin: headers.origin ?? headers.Origin, ...outcome };
  } finally {
    await chrome.closePage(page);
  }
}
