import { AtlassianHttpError, type AtlassianClient } from "../atlassian-client.js";

/**
 * SCRUM-536. confluence_search's refusals, told apart by Atlassian's own
 * answer, with that answer after the words.
 *
 * - 400: when Atlassian's message is one of the CQL complaints recorded
 *   from it (`CQL_REJECTED`: a query it cannot parse, a missing closing
 *   parenthesis, a field that does not exist), Confluence rejected the CQL
 *   query; any other 400 (a refused limit) is only a refused search. Either
 *   way Atlassian's message, which names the cause, follows.
 * - 404: read against the site list accessible-resources returned for the
 *   token (`confluenceAccess`). Only when that list positively shows no
 *   Confluence scope on the site called AND one on another site does the
 *   answer say this connection has no Confluence access there and name the
 *   other site, because the connector calls only the first site. Every other
 *   404 gets the plain words, which claim nothing beyond the 404.
 * - Anything else stays as it was.
 *
 * What is relayed is Atlassian's own `message` from the body, or the body
 * text when it has none, capped at `RELAY_MAX` characters: never our request
 * line, whose CQL would use up the cap before Atlassian's cause. The error
 * stays an AtlassianHttpError with Atlassian's status, so `_meta` says what
 * it said before.
 */

/** Atlassian's exception kind and the start of its message, for the three CQL
 * complaints recorded from Confluence's search. Anything else is not called
 * a CQL problem. */
const CQL_REJECTED =
  /BadRequestException: (?:Could not parse cql\b|Missing closing parenthesis\b|No field exists with the name\b)/;

/** The most of Atlassian's text an answer relays. */
const RELAY_MAX = 500;

/** Atlassian's own words for the refusal: the body's `message` when it has
 * one, else the body, else (no body kept) the error's text. */
function atlassianText(err: AtlassianHttpError): string {
  if (err.body === undefined) return err.message;
  try {
    const parsed = JSON.parse(err.body) as { message?: unknown } | null;
    if (parsed && typeof parsed.message === "string") return parsed.message;
  } catch {
    // Not JSON: the body itself is the text.
  }
  return err.body;
}

function relay(text: string): string {
  return `(Atlassian: ${text.length > RELAY_MAX ? `${text.slice(0, RELAY_MAX)}\u2026` : text})`;
}

export async function confluenceSearchRefusal(client: AtlassianClient, err: unknown): Promise<unknown> {
  if (!(err instanceof AtlassianHttpError)) return err;
  const text = atlassianText(err);
  const atlassian = relay(text);
  if (err.status === 400) {
    const words = CQL_REJECTED.test(text)
      ? "Confluence rejected the CQL query, so nothing was searched."
      : "Confluence refused the search.";
    return new AtlassianHttpError(`${words} ${atlassian}`, err.status);
  }
  if (err.status !== 404) return err;

  let access: Awaited<ReturnType<AtlassianClient["confluenceAccess"]>>;
  try {
    access = await client.confluenceAccess();
  } catch {
    return err;
  }
  const site = `${access.site.name} (${access.site.url})`;
  if (access.confluence === false && access.other) {
    return new AtlassianHttpError(
      `This connection has no Confluence access on ${site}. ` +
        `${access.other.name} (${access.other.url}), another site it reaches, has Confluence; ` +
        `this connector calls only the first site Atlassian lists. ${atlassian}`,
      err.status
    );
  }
  return new AtlassianHttpError(`Atlassian answered 404 for the Confluence search path on ${site}. ${atlassian}`, err.status);
}
