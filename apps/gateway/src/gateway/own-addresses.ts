import type { Database } from "@datatorag-mcp/db";
import { listConnectedAccounts } from "./connected-accounts";
import { ownAddresses } from "./outward-targets";
import { resolveUserEmail } from "./user-email";

/**
 * The user's own addresses, read once for a request: the addresses of every
 * account they have connected in their personal space, and the address they
 * sign in with.
 *
 * It fails closed and never throws. If the accounts cannot be read the set is
 * empty, so every send counts as one to somebody else. The sign-in reader
 * answers null when it cannot read, which leaves that one address out.
 */
export async function readOwnAddresses(db: Database, userId: string): Promise<ReadonlySet<string>> {
  try {
    const [accounts, signIn] = await Promise.all([listConnectedAccounts(db, userId), resolveUserEmail(db, userId)]);
    return ownAddresses(
      accounts.map((account) => account.accountEmail),
      signIn
    );
  } catch (err) {
    // The message only: an error from a query can carry the values it was given.
    console.warn(
      `[own-addresses] could not be read for user=${userId}: ${err instanceof Error ? err.message : "unknown error"}`
    );
    return new Set();
  }
}
