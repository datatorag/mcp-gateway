/**
 * The approved difference is a fixed list, not today's declarations: with
 * Atlassian marked restricted to staff here (as a later change might), its
 * hidden tools, its gate outcomes, and its dropped offer are unexpected
 * differences, and the run FAILs with exit 1. Only Brevo, Slack, and PostHog
 * count as approved.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { mcpServers, tools, users, type Database } from "@datatorag-mcp/db";
import { getTestDb, insertTestUser, isDockerAvailable, stopTestDb } from "../../test-utils/db";
import { seedConnection } from "../../test-utils/seed-connection";

vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("../../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/brevo", () => ({ isInternalEmail: () => false }));
// Atlassian restricted to staff, in this file only.
vi.mock("../connectors/registry", async (orig) => {
  const real = await orig<typeof import("../connectors/registry")>();
  return {
    ...real,
    CONNECTOR_REGISTRY: real.CONNECTOR_REGISTRY.map((c) =>
      c.id === "atlassian" ? { ...c, visibility: "restricted" as const, entitledTo: ["staff" as const] } : c
    ),
  };
});

const { zeroDiffCommand } = await import("./zero-diff");
const { REGISTRY_CLASSIFICATION } = await import("../playground/registry-snapshot");
const { CONNECTOR_REGISTRY } = await import("../connectors/registry");
const { NAMESPACE_SEPARATOR } = await import("../plugin-manager");

const ATLASSIAN_TOOLS = REGISTRY_CLASSIFICATION.filter(([n]) => n.startsWith(`atlassian-mcp${NAMESPACE_SEPARATOR}`)).length;

async function seedRegistry(db: Database) {
  const slugs = new Set<string>(REGISTRY_CLASSIFICATION.map(([name]) => name.slice(0, name.indexOf(NAMESPACE_SEPARATOR))));
  for (const c of CONNECTOR_REGISTRY) slugs.add(c.pluginSlug);
  const ids = new Map<string, string>();
  let port = 43000;
  for (const slug of slugs) {
    const [row] = await db.insert(mcpServers).values({ slug, name: slug, containerPort: port++, status: "active" }).returning({ id: mcpServers.id });
    ids.set(slug, row.id);
  }
  await db.insert(tools).values(
    REGISTRY_CLASSIFICATION.map(([namespacedName]) => {
      const slug = namespacedName.slice(0, namespacedName.indexOf(NAMESPACE_SEPARATOR));
      return { mcpServerId: ids.get(slug)!, name: namespacedName.slice(slug.length + NAMESPACE_SEPARATOR.length), namespacedName };
    })
  );
}

describe.skipIf(!isDockerAvailable())("a connector restricted after the access view shipped", () => {
  let db: Database;

  beforeAll(async () => {
    db = await getTestDb();
    await seedRegistry(db);
    const holder = await insertTestUser(db);
    await seedConnection(db, { userId: holder, service: "atlassian", email: `a-${holder}@example.com` });
    const staff = await insertTestUser(db);
    await db.update(users).set({ role: "admin" }).where(eq(users.id, staff));
    await seedConnection(db, { userId: staff, service: "atlassian", email: `a-${staff}@example.com` });
  }, 120_000);

  afterAll(async () => {
    await stopTestDb();
  });

  it("counts its differences as unexpected, and FAILs with exit 1", async () => {
    expect(ATLASSIAN_TOOLS).toBeGreaterThan(0);
    const lines: string[] = [];
    const code = await zeroDiffCommand(db, [], { log: (l) => lines.push(l), error: (l) => lines.push(l) });
    const value = (prefix: string) => lines.find((l) => l.startsWith(`access zero-diff: ${prefix} `))?.slice(`access zero-diff: ${prefix} `.length);
    // The holder who is not staff: every Atlassian tool dropped from the
    // listing and refused at the gate, and Atlassian no longer offered.
    expect(value("users differing")).toBe("1");
    expect(value("unexpected listed_before_only")).toBe(String(ATLASSIAN_TOOLS));
    expect(value("unexpected gate_outcome")).toBe(String(ATLASSIAN_TOOLS));
    expect(value("unexpected offered_services")).toBe("1");
    expect(lines.at(-1)).toBe("access zero-diff: FAIL");
    expect(code).toBe(1);
  });
});
