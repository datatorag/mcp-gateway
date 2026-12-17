import type { AccountRole, CaseContext, ToolResult } from "./types";
import { cleanupAll } from "./cleanup";
import { expectOk, resultJson } from "./result-json";
import { arrivalQuery, deliveredFromSearch, searchHits } from "./mail-parts";

/**
 * The two steps every case that sends a message carrying a token repeats
 * (D12's pattern, shared by the Gmail parity cases GM16 to GM18 and GM23):
 * register the sweep that trashes what the case sent BEFORE waiting on it,
 * then wait for the delivered copy in one mailbox and answer its id.
 *
 * Both search the run stamp and the token, so neither can reach mail another
 * run or another case sent, and the trash itself is `trashOwnMessage`, which
 * refuses any message whose subject lacks this run's stamp.
 *
 * The case hands in its own search and read for each mailbox, so every tool
 * call, and the role it runs as, stays a literal in the case's source, where
 * the declared-versus-called and role checks read it.
 */
type MailRole = Extract<AccountRole, "sender" | "reader">;
export type MailCalls = Record<
  MailRole,
  { search(query: string): Promise<ToolResult>; read(id: string): Promise<ToolResult> }
>;

/** The flattened read of one message, as `gmail_read` with `text_only` answers it. */
export type ReadMessage = { threadId?: string; to?: string; cc?: string; subject?: string; body?: string };

export async function readText(io: MailCalls, id: string, as: MailRole): Promise<ReadMessage> {
  return resultJson<ReadMessage>("gmail_read", await io[as].read(id));
}

/**
 * Register the sweep for `token` in `as`'s mailbox. An unreadable search is
 * refused rather than read as empty, so a sweep that could not run is a
 * leaked run, never a clean one (see D12).
 */
export function deferSweep(ctx: CaseContext, io: MailCalls, runStamp: string, token: string, as: MailRole): void {
  ctx.defer(`trash ${token} in the ${as} mailbox`, async () => {
    const listed = searchHits(await io[as].search(arrivalQuery(`"${runStamp}" ${token}`)));
    if (listed === null) {
      ctx.evidence(`RESIDUE: the sweep in the ${as} mailbox could not read its own search`);
      throw new Error("gmail_search answered without a list anywhere in it, so the sweep could not run");
    }
    const ids = (listed as { id?: string }[]).flatMap((hit) => (hit.id ? [hit.id] : []));
    await cleanupAll(ids, async (id) => {
      await ctx.trashOwnMessage(id, { as });
    });
  });
}

/** The id of the delivered message in `as`'s mailbox whose body carries `token`. */
export function deliveredWithToken(
  ctx: CaseContext,
  io: MailCalls,
  what: string,
  runStamp: string,
  token: string,
  as: MailRole
): Promise<string> {
  return ctx.until(
    what,
    async () => {
      // An error from the search fails the step in its own words, rather than
      // reading as "nothing arrived yet" until the poll times out.
      const found = expectOk("gmail_search", await io[as].search(arrivalQuery(`"${runStamp}" ${token}`)));
      for (const id of deliveredFromSearch(found)) {
        const read = await readText(io, id, as);
        if (typeof read.body === "string" && read.body.includes(token)) return id;
      }
      return undefined;
    },
    { everyMs: 5_000, forMs: 120_000 }
  );
}

/** Whether an address header names `address`, case aside. */
export function names(header: unknown, address: string): boolean {
  return typeof header === "string" && header.toLowerCase().includes(address.toLowerCase());
}
