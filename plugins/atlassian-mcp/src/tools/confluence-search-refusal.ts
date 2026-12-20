import { AtlassianHttpError, type AtlassianClient } from "../atlassian-client.js";

/**
 * SCRUM-536. confluence_search's refusals, told apart by Atlassian's own
 * answer, with that answer after the words.
 *
 * - 400: Confluence rejected the CQL query. Atlassian answers 400 for
 *   several causes (a query it cannot parse, a field that does not exist, a
 *   value it cannot read), and its message names which, so ours says only
 *   that the query was rejected.
 * - 404: read against the site list accessible-resources returned for the
 *   token (`confluenceAccess`). A site listed with no Confluence scope has no
 *   Confluence for this connection; when another listed site has one, that is
 *   named too, because the connector calls only the first site. A site listed
 *   with Confluence access, or a list without scopes, gets no claim beyond
 *   the 404 itself.
 * - Anything else stays as it was.
 *
 * The error stays an AtlassianHttpError with Atlassian's status, so `_meta`
 * says what it said before.
 */
export async function confluenceSearchRefusal(client: AtlassianClient, err: unknown): Promise<unknown> {
  if (!(err instanceof AtlassianHttpError)) return err;
  const atlassian = `(Atlassian: ${err.message})`;
  if (err.status === 400) {
    return new AtlassianHttpError(`Confluence rejected the CQL query, so nothing was searched. ${atlassian}`, err.status);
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
