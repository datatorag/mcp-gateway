import { and, eq } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { mcpServers, tools } from "@datatorag-mcp/db";
import { SOURCE_ACCESS_OFF, type CrossFileOptions } from "./file-crossing";
import { resolveServiceToken } from "./service-token";
import { buildPluginServerUrl } from "./user-tools";
import { accessFor, type AccessView } from "./access/access";

/**
 * How a referenced file's source is reached for ONE user: that user's token
 * for the service, and the address of the plugin that holds the file.
 *
 * One definition, used by every reader of a file reference (the plugin
 * crossing, the download link tool, the download route), so a file is read
 * the same way whoever asks. The user is bound here: nothing built from
 * this can ask for anyone else's token.
 *
 * A source is used only when this user may use it: when the user's access
 * view switches off the source's read tool, the token is not resolved and
 * the source answers in the words of one that is not connected, without the
 * mark that would pause a schedule. One view for the
 * resolvers' life, built on first use; it reads nothing to decide a public
 * tool.
 *
 * The registry's own switches are another matter: a read tool with
 * `enabled = false`, or a plugin that is not active, is off for everyone, and
 * the connection is fine. There the plugin has no address, and the crossing
 * says the connector is not available.
 */
export function sourceResolversFor(
  db: Database,
  userId: string
): Pick<CrossFileOptions, "resolveToken" | "resolvePluginUrl"> {
  let view: AccessView | undefined;
  return {
    // The resolution is handed on as the gateway made it, so the crossing
    // can tell a missing or dead connection (which pauses a schedule) from
    // a source it cannot read for another reason (which does not). A read
    // tool switched off is one of those: it is said like a source that is
    // not connected, and it is not one.
    resolveToken: async (service, account, readTool) => {
      view ??= accessFor(db, userId);
      if ((await view.tool(readTool)).state === "off") return SOURCE_ACCESS_OFF;
      return resolveServiceToken(db, userId, service, account);
    },
    resolvePluginUrl: async (slug, readTool) => {
      const [row] = await db
        .select({
          slug: mcpServers.slug,
          containerPort: mcpServers.containerPort,
          githubRepoUrl: mcpServers.githubRepoUrl,
          // Null for a tool with no row, which is not switched off.
          toolEnabled: tools.enabled,
        })
        .from(mcpServers)
        .leftJoin(tools, eq(tools.namespacedName, readTool))
        .where(and(eq(mcpServers.slug, slug), eq(mcpServers.status, "active")))
        .limit(1);
      return row && row.toolEnabled !== false ? buildPluginServerUrl(row) : null;
    },
  };
}
