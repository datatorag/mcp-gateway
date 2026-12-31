/**
 * What the captured parity pin reads, for eight fixed users: the whole
 * tools/list answer, the offered services and the initialize instructions,
 * and the gate outcome of a call to every registry-snapshot tool and every
 * built-in: "built-in runs" for a built-in the user is served, "reached the
 * allowance" for a call that passed the access gate, or the refusal text.
 *
 * One module for both runs: the capture, made once against the code before
 * the access view (see `CAPTURED_FROM`), and `parity-captured.test.ts`, which
 * makes the same capture through today's code and compares it with the
 * checked-in file byte for byte. It imports only what both trees export, and
 * every input is fixed (user ids, emails, registry rows, connections), so the
 * same code gives the same bytes.
 *
 * The caller mocks analytics, the plan allowance (`parityAllowance`: refusing
 * every plugin call with `PARITY_ALLOWANCE`, except for the users in
 * `PARITY_OPEN_ALLOWANCE_USERS`), and the vendor's listing (`PARITY_VENDOR_TOOLS`),
 * and sets the placeholder scrape settings (`PARITY_SCRAPE_ENV`) so the
 * scrape built-ins are available, all from `parity-capture-stubs.ts`,
 * exactly as `parity-captured.test.ts` does.
 */

import { connectedAccounts, mcpServers, serviceConnections, tools, users, type Database } from "@datatorag-mcp/db";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { BUILT_IN_TOOLS, createMcpServer, findVisibleBuiltin } from "../mcp-server";
import { offeredServiceIdsFor } from "../service-launch";
import { serverInstructions } from "../server-instructions";
import { sealedColumns } from "../token-crypto";
import { NAMESPACE_SEPARATOR } from "../plugin-manager";
import { REGISTRY_CLASSIFICATION } from "../playground/registry-snapshot";
import { CONNECTOR_REGISTRY } from "../connectors/registry";
import type { ConnectionPool } from "../pool";
import { PARITY_ALLOWANCE, withoutLinkToken } from "./parity-capture-stubs";
import { capturedSnapshot } from "./parity-capture-later-tools";

export const CAPTURED_FROM =
  "Captured from commit c4f88670 (main before the access view) by access/parity-capture.ts, with the scrape settings on (PARITY_SCRAPE_ENV) and the allowance open for the two users who call restricted tools by name (PARITY_OPEN_ALLOWANCE_USERS); compared byte for byte by access/parity-captured.test.ts. Recaptured for one approved change, restricted connectors hidden from users who are not entitled: a restricted connector's tools are unknown to every user who is not entitled to it, so a user who is not staff is listed none of them, and a call to one by name past the allowance answers as a name with no registered server does. Changed again for one approved line: the initialize instructions end by saying a result can hold text other people wrote. Every other entry is as captured.";


const PUBLIC_SERVICES = ["google-workspace", "atlassian", "notion"] as const;
const STAFF_SERVICES = ["brevo", "slack", "posthog"] as const;

type CaptureFixture = {
  key: string;
  userId: string;
  staff: boolean;
  onGwsList: boolean;
  services: readonly string[];
  /** When set, the only names this user calls, past an open allowance
   * (`PARITY_OPEN_ALLOWANCE_USERS`); otherwise every registry-snapshot tool
   * and built-in, stopped at a refusing allowance. */
  calls?: readonly string[];
};

/** What the users past an open allowance call: restricted connectors' tools
 * (a registered one with a schema, so a holder's call stops at argument
 * validation and reaches no plugin; one the registry does not have; a
 * superseded plugin's; a vendor's), then names with no registered server and
 * no server part, to compare against. */
const BY_NAME_CALLS = [
  "brevo-mcp__lists_get",
  "slack-mcp__slack_users_lookup",
  "slack-mcp__no_such_tool",
  "posthog-mcp__posthog_project_get",
  "posthog__exec",
  "foo__x",
  "no_such_tool",
] as const;

const userIdFor = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const emailFor = (n: number) => `parity-${n}@example.com`;

/** The parity test's users, with fixed ids and literal service lists, so
 * nothing about the inputs depends on the code under test. */
export const CAPTURE_FIXTURES: readonly CaptureFixture[] = [
  { key: "plain, no connections", userId: userIdFor(1), staff: false, onGwsList: false, services: [] },
  { key: "staff, no connections", userId: userIdFor(2), staff: true, onGwsList: false, services: [] },
  { key: "plain, every public connection", userId: userIdFor(3), staff: false, onGwsList: false, services: PUBLIC_SERVICES },
  { key: "on the gws_run list, every public connection", userId: userIdFor(4), staff: false, onGwsList: true, services: PUBLIC_SERVICES },
  {
    key: "staff on the gws_run list, every connection",
    userId: userIdFor(5),
    staff: true,
    onGwsList: true,
    services: [...PUBLIC_SERVICES, ...STAFF_SERVICES],
  },
  { key: "not staff, holding a Slack connection", userId: userIdFor(6), staff: false, onGwsList: false, services: ["slack"] },
  {
    key: "not staff, no connections, calling restricted tools by name past the allowance",
    userId: userIdFor(7),
    staff: false,
    onGwsList: false,
    services: [],
    calls: BY_NAME_CALLS,
  },
  {
    key: "not staff, holding Brevo and PostHog, calling restricted tools by name past the allowance",
    userId: userIdFor(8),
    staff: false,
    onGwsList: false,
    services: ["brevo", "posthog"],
    calls: BY_NAME_CALLS,
  },
];

/** The value GWS_RUN_ALLOWED_ACCOUNTS takes for the capture. */
export const CAPTURE_ALLOWLIST = CAPTURE_FIXTURES.filter((f) => f.onGwsList)
  .map((f) => emailFor(Number(f.userId.slice(-1))))
  .join(",");

async function seedConnection(db: Database, userId: string, service: string, email: string, extra: {
  isDefault: boolean;
  scopes?: string | null;
  externalAccountId?: string;
  label?: string;
}) {
  const id = randomUUID();
  await db.insert(serviceConnections).values({
    id,
    userId,
    service,
    ...sealedColumns("service_connections", { userId, rowId: id }, { accessToken: `access-${id}`, refreshToken: `refresh-${id}` }),
    scopes: extra.scopes ?? null,
  });
  await db.insert(connectedAccounts).values({
    userId,
    connectorType: service,
    accountEmail: email,
    externalAccountId: extra.externalAccountId ?? null,
    label: extra.label ?? null,
    serviceConnectionId: id,
    isDefault: extra.isDefault,
  });
}

/** Seeds a fresh database: one active server per snapshot plugin and per
 * connector plugin (so every launch gate is open), one row per snapshot tool
 * with its hints, and the eight users with their connections. A tool added
 * to the snapshot after the capture gets no row (`capturedSnapshot`): a
 * row's hints follow its place in the list, so one more tool would change
 * the answers for every tool after it. */
export async function seedCaptureWorld(db: Database): Promise<void> {
  const slugs = new Set<string>(REGISTRY_CLASSIFICATION.map(([name]) => name.slice(0, name.indexOf(NAMESPACE_SEPARATOR))));
  for (const c of CONNECTOR_REGISTRY) slugs.add(c.pluginSlug);
  const ids = new Map<string, string>();
  let port = 41000;
  for (const slug of slugs) {
    const [row] = await db
      .insert(mcpServers)
      .values({ slug, name: slug, containerPort: port++, status: "active" })
      .returning({ id: mcpServers.id });
    ids.set(slug, row.id);
  }
  await db.insert(tools).values(
    capturedSnapshot().map(([namespacedName, kind], i) => {
      const slug = namespacedName.slice(0, namespacedName.indexOf(NAMESPACE_SEPARATOR));
      return {
        mcpServerId: ids.get(slug)!,
        name: namespacedName.slice(slug.length + NAMESPACE_SEPARATOR.length),
        namespacedName,
        description: `Fixture description of ${namespacedName}.`,
        inputSchemaJson: i % 7 === 0 ? null : { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
        readOnlyHint: i % 5 === 0 ? null : kind === "read",
        destructiveHint: kind === "write" ? i % 2 === 0 : null,
      };
    })
  );
  for (const f of CAPTURE_FIXTURES) {
    const n = Number(f.userId.slice(-1));
    await db.insert(users).values({ id: f.userId, email: emailFor(n), emailVerified: true, ...(f.staff ? { role: "admin" } : {}) });
    for (const service of f.services) {
      await seedConnection(db, f.userId, service, `${service}-parity-${n}@example.com`, {
        isDefault: true,
        scopes: service === "google-workspace" ? "openid email" : null,
        ...(service === "notion" ? { externalAccountId: `ws-parity-${n}`, label: "Fixture workspace" } : {}),
      });
      if (service === "google-workspace") {
        await seedConnection(db, f.userId, service, `second-parity-${n}@example.com`, { isDefault: false });
      }
    }
  }
}

const poolStub = { acquire: async () => undefined, release: () => undefined } as unknown as ConnectionPool;

/** The built-ins a signed-in /mcp session has: its surface, and those
 * available in this process. */
function sessionEntries() {
  return BUILT_IN_TOOLS.filter((t) => (!t.surfaces || t.surfaces.includes("mcp")) && (!t.available || t.available()));
}

async function connect(db: Database, userId: string) {
  const server = createMcpServer(userId, db, poolStub, { baseUrl: "https://gw.example.test" });
  const client = new Client({ name: "parity-capture", version: "0.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  return { client, ct };
}

/** The capture of one seeded world, as the file holds it. */
export async function captureWorld(db: Database): Promise<string> {
  const entries = sessionEntries();
  const names = [...capturedSnapshot().map(([n]) => n), ...BUILT_IN_TOOLS.map((t) => t.definition.name)];
  const captured: Record<string, unknown> = {};
  for (const f of CAPTURE_FIXTURES) {
    const { client, ct } = await connect(db, f.userId);
    const seen: JSONRPCMessage[] = [];
    const onmessage = ct.onmessage!;
    ct.onmessage = (m, extra) => {
      seen.push(m);
      onmessage(m, extra);
    };
    await client.listTools();
    const answer = seen.find((m) => "result" in m && m.result && "tools" in m.result) as { result: unknown } | undefined;
    const offered = [...(await offeredServiceIdsFor(db, f.userId))];
    const gate: Record<string, string> = {};
    for (const name of f.calls ?? names) {
      // A built-in this user is served runs (its handler is not called
      // here); any other name is called, and its answer is either the
      // stand-in allowance's refusal, meaning it passed the access gate, or
      // the gate's own refusal.
      if (await findVisibleBuiltin(db, f.userId, name, entries)) {
        gate[name] = "built-in runs";
        continue;
      }
      const result = (await client.callTool({ name, arguments: {} })) as { content?: { text?: string }[] };
      const text = result.content?.[0]?.text ?? null;
      gate[name] = text === PARITY_ALLOWANCE ? "reached the allowance" : withoutLinkToken(String(text));
    }
    await client.close();
    captured[f.key] = { toolsList: answer?.result ?? null, offered, instructions: serverInstructions(offered), gate };
  }
  return `${JSON.stringify({ _source: CAPTURED_FROM, users: captured }, null, 2)}\n`;
}
