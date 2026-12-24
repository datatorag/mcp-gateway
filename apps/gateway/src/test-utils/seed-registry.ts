import { mcpServers, tools, type Database } from "@datatorag-mcp/db";
import { CONNECTOR_REGISTRY } from "../gateway/connectors/registry";
import { REGISTRY_CLASSIFICATION } from "../gateway/playground/registry-snapshot";
import { NAMESPACE_SEPARATOR } from "../gateway/plugin-manager";

/**
 * The tools registry as the reviewed snapshot has it: one active server per
 * plugin the snapshot names and per connector (so every launch gate is
 * open), and one enabled tool per snapshot entry. Returns each server's id
 * by its slug.
 */
export async function seedRegistry(db: Database): Promise<Map<string, string>> {
  const slugOf = (namespacedName: string) => namespacedName.slice(0, namespacedName.indexOf(NAMESPACE_SEPARATOR));
  const slugs = new Set<string>([
    ...REGISTRY_CLASSIFICATION.map(([name]) => slugOf(name)),
    ...CONNECTOR_REGISTRY.map((c) => c.pluginSlug),
  ]);
  const servers = await db
    .insert(mcpServers)
    .values([...slugs].map((slug, i) => ({ slug, name: slug, containerPort: 42000 + i, status: "active" as const })))
    .returning({ id: mcpServers.id, slug: mcpServers.slug });
  const ids = new Map(servers.map(({ id, slug }) => [slug, id]));
  await db.insert(tools).values(
    REGISTRY_CLASSIFICATION.map(([namespacedName]) => {
      const slug = slugOf(namespacedName);
      return {
        mcpServerId: ids.get(slug)!,
        name: namespacedName.slice(slug.length + NAMESPACE_SEPARATOR.length),
        namespacedName,
        description: `Fixture description of ${namespacedName}.`,
      };
    })
  );
  return ids;
}
