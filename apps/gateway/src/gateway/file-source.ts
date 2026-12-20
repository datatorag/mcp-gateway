import { eq } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { mcpServers } from "@datatorag-mcp/db";
import type { CrossFileOptions } from "./file-crossing";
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
 * the source answers as one that is not connected. One view for the
 * resolvers' life, built on first use; it reads nothing to decide a public
 * tool.
 */
export function sourceResolversFor(
  db: Database,
  userId: string
): Pick<CrossFileOptions, "resolveToken" | "resolvePluginUrl"> {
  let view: AccessView | undefined;
  return {
    // An account value naming more than one account resolves to nothing
    // here; no file source today has more than one account per email.
    resolveToken: async (service, account, readTool) => {
      view ??= accessFor(db, userId);
      if ((await view.tool(readTool)).state === "off") return null;
      const resolved = await resolveServiceToken(db, userId, service, account);
      // A failed refresh is still a source that cannot be read; it gets its
      // own words in a follow-up (SCRUM-190).
      return resolved && ("ambiguous" in resolved || "refreshFailed" in resolved) ? null : resolved;
    },
    resolvePluginUrl: async (slug) => {
      const [row] = await db
        .select({
          slug: mcpServers.slug,
          containerPort: mcpServers.containerPort,
          githubRepoUrl: mcpServers.githubRepoUrl,
        })
        .from(mcpServers)
        .where(eq(mcpServers.slug, slug))
        .limit(1);
      return row ? buildPluginServerUrl(row) : null;
    },
  };
}
