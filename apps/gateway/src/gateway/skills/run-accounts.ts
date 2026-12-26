import type { Database } from "@datatorag-mcp/db";
import { runAccountsFrom, type RunAccount } from "@/lib/skills";
import { accessFor, usableAccounts } from "../access/access";
import { listConnectedAccounts } from "../connected-accounts";

/**
 * The accounts a skill run's message lists for this viewer, in the message's
 * order: every connected account whose service's tools are theirs.
 *
 * The one lookup, for every run. The Agent page seeds the run message with
 * it, and the chat route rebuilds the message with it and compares the two
 * texts whole, so both read it here: two lookups that could answer
 * differently would make the two texts differ. The scheduled run's engine
 * builds its message with it too.
 *
 * An entitlement that cannot be read fails the lookup, as it fails every
 * access decision, and no caller then has a message. The list tells the
 * model which accounts the run may use, so it holds only what was read: an
 * account dropped on a failed read would be missing from a list the model is
 * told is the whole answer, and a skill that needs only that service would
 * be told that nothing is connected.
 */
export async function runAccountsFor(db: Database, viewer: string): Promise<RunAccount[]> {
  return runAccountsFrom(await usableAccounts(await listConnectedAccounts(db, viewer), accessFor(db, viewer)));
}
