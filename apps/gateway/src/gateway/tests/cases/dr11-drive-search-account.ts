import type { TestCase } from "../types";
import { resultJson } from "../result-json";

type Search = { files?: unknown[]; account?: string; account_defaulted?: boolean };

/**
 * DR11 (Drive scenario, GWS visible omissions): drive_search names the
 * account it searched, and it is the account the call ran as.
 *
 * The runner always names the role's account, so the gateway resolves that
 * row and tells the plugin; the answer's `account` must be the role's own
 * configured address, compared without case, and the call is not a default
 * one, so `account_defaulted` is absent. The address is never written into
 * the evidence. The search is of the fixture folder and changes nothing, so
 * there is nothing to clean up.
 */
export const dr11DriveSearchAccount: TestCase = {
  id: "DR11",
  title: "a search names the account whose Drive it searched",
  covers: ["gws-mcp__drive_search"],
  accounts: ["sender"],
  fixtures: ["folder"],
  run: async (ctx) => {
    const answer = resultJson<Search>(
      "drive_search",
      await ctx.call(
        "gws-mcp__drive_search",
        { query: `'${ctx.fixture("folder")}' in parents and trashed = false`, page_size: 1 },
        { as: "sender" }
      )
    );
    const named = typeof answer.account === "string" ? answer.account.trim().toLowerCase() : null;
    const matches = named !== null && named === ctx.address("sender").trim().toLowerCase();
    ctx.evidence(`the answer names an account: ${named !== null}; it is the sender role's: ${matches}; account_defaulted: ${answer.account_defaulted}`);
    if (named === null) throw new Error("drive_search did not name the account it searched");
    if (!matches) throw new Error("drive_search named an account other than the one the call ran as");
    if (answer.account_defaulted !== undefined) throw new Error("a call that named its account is reported as a default one");
  },
};
