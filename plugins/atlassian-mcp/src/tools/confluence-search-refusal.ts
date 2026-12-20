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
 *   token (`confluenceAccess`). A site listed with no Confluence scope has no
 *   Confluence for this connection; when another listed site has one, that is
 *   named too, because the connector calls only the first site. A site listed
 *   with Confluence access, or a list without scopes, gets no claim beyond
 *   the 404 itself.
 * - Anything else stays as it was.
 *
 * Atlassian's text is relayed capped at `RELAY_MAX` characters. The error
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

function relay(err: AtlassianHttpError): string {
  const text = err.message.length > RELAY_MAX ? `${err.message.slice(0, RELAY_MAX)}\u2026` : err.message;
  return `(Atlassian: ${text})`;
}

export async function confluenceSearchRefusal(client: AtlassianClient, err: unknown): Promise<unknown> {
  if (!(err instanceof AtlassianHttpError)) return err;
  const atlassian = relay(err);
  if (err.status === 400) {
    const words = CQL_REJECTED.test(err.message)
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
  if (access.confluence === false) {
    const elsewhere = access.other
      ? `${access.other.name} (${access.other.url}), another site this connection reaches, has Confluence; this connector calls only the first site Atlassian lists. `
      : "";
    return new AtlassianHttpError(
      `The Atlassian site ${site} has no Confluence for this connection: Atlassian lists no Confluence access for it, ` +
        `so there is no Confluence to search. ${elsewhere}${atlassian}`,
      err.status
    );
  }
  const listed = access.confluence === true ? ", a site it lists with Confluence access" : "";
  return new AtlassianHttpError(
    `Atlassian answered 404 for the Confluence search path on ${site}${listed}. ${atlassian}`,
    err.status
  );
}
