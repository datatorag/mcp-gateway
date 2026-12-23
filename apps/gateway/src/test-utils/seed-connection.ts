import { randomInt, randomUUID } from "node:crypto";
import {
  connectedAccounts,
  organizations,
  ORGANIZATION_SLUG_ALPHABET,
  ORGANIZATION_SLUG_LENGTH,
  serviceConnections,
  type Database,
} from "@datatorag-mcp/db";
import { sealedColumns } from "../gateway/token-crypto";

/**
 * One connected account as a test plants it: a `service_connections` row
 * with its tokens sealed to the row, and the `connected_accounts` row that
 * points at it. Written directly, not through `upsertServiceAccount`, so a
 * suite comparing that code's reads has rows no code under test wrote.
 * `organizationId` sets the row's organization_id, which puts it outside
 * the personal space. `connectedAt` sets the connect time on both rows, so
 * a test can make connect order differ from insert order, and `accountId`
 * the account row's id, so it can decide a tie.
 */
export async function seedConnection(
  db: Database,
  opts: {
    userId: string;
    service: string;
    email: string;
    isDefault?: boolean;
    scopes?: string | null;
    externalAccountId?: string | null;
    label?: string | null;
    organizationId?: string | null;
    expiresAt?: Date | null;
    connectedAt?: Date;
    accountId?: string;
  }
): Promise<{ connectionId: string; accountId: string; accessToken: string }> {
  const connectionId = randomUUID();
  const accessToken = `access-${connectionId}`;
  await db.insert(serviceConnections).values({
    id: connectionId,
    userId: opts.userId,
    service: opts.service,
    ...sealedColumns(
      "service_connections",
      { userId: opts.userId, rowId: connectionId },
      { accessToken, refreshToken: `refresh-${connectionId}` }
    ),
    scopes: opts.scopes ?? null,
    tokenExpiresAt: opts.expiresAt ?? null,
    organizationId: opts.organizationId ?? null,
    ...(opts.connectedAt ? { connectedAt: opts.connectedAt } : {}),
  });
  const [account] = await db
    .insert(connectedAccounts)
    .values({
      userId: opts.userId,
      connectorType: opts.service,
      accountEmail: opts.email,
      externalAccountId: opts.externalAccountId ?? null,
      label: opts.label ?? null,
      serviceConnectionId: connectionId,
      isDefault: opts.isDefault ?? true,
      organizationId: opts.organizationId ?? null,
      ...(opts.connectedAt ? { createdAt: opts.connectedAt } : {}),
      ...(opts.accountId ? { id: opts.accountId } : {}),
    })
    .returning({ id: connectedAccounts.id });
  return { connectionId, accountId: account.id, accessToken };
}

/** A slug of the shape `organizations.slug` must have, drawn at random so
 * two fixtures do not collide on its unique key. */
export function fixtureOrganizationSlug(): string {
  return Array.from(
    { length: ORGANIZATION_SLUG_LENGTH },
    () => ORGANIZATION_SLUG_ALPHABET[randomInt(ORGANIZATION_SLUG_ALPHABET.length)]
  ).join("");
}

/** An organizations row, for a test that sets organization_id. */
export async function seedOrganization(db: Database): Promise<string> {
  const id = randomUUID();
  await db.insert(organizations).values({ id, kind: "company", name: "Fixture org", slug: fixtureOrganizationSlug() });
  return id;
}
