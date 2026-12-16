/**
 * What the gateway tells a session beside the token (GWS step 1, item 3):
 * which Google account the call runs as, and, when the call named none, how
 * many other Google accounts the user has connected.
 *
 * The gateway resolves the account; this plugin cannot know it otherwise.
 * Both values come from HTTP headers the gateway sets from the account row it
 * resolved, read once per session in `index.ts`. They are never read from a
 * tool's arguments: no tool here declares an `account` argument, so one is
 * refused by `validateArgs` before anything runs. The gateway is the only
 * caller of this server.
 *
 * Read by `accountEcho` (drive_search names the account) and `accountLink`
 * (a draft's Gmail link opens that account's mailbox).
 *
 *   X-DataToRAG-Account          the address, percent-encoded
 *   X-DataToRAG-Other-Accounts   sent only when the call named no account and
 *                                other Google accounts are connected
 */

import { draftLink } from "./tools/gmail-links.js";
import { withFields } from "./tools/response.js";

export type CallContext = {
  /** The address of the Google account the call runs as. */
  account?: string;
  /** Set only when the call named no account: how many other Google
   * accounts are connected. */
  otherAccounts?: number;
};

type Headers = Record<string, string | string[] | undefined>;

const ACCOUNT_HEADER = "x-datatorag-account";
const OTHERS_HEADER = "x-datatorag-other-accounts";

/** The longest address the account header may carry. */
const MAX_ADDRESS = 320;

function one(headers: Headers, name: string): string | undefined {
  const value = headers[name];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function address(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let value: string;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  // An address and nothing else: no control characters, no spaces, an @.
  if (value.length > MAX_ADDRESS || !value.includes("@") || /[\s\p{Cc}]/u.test(value)) return undefined;
  return value;
}

export function callContextFrom(headers: Headers): CallContext {
  const account = address(one(headers, ACCOUNT_HEADER));
  if (!account) return {};
  const others = one(headers, OTHERS_HEADER);
  return /^[1-9]\d{0,3}$/.test(others ?? "") ? { account, otherAccounts: Number(others) } : { account };
}

/** The draft tools, whose `gmail_url` opens the draft in Gmail. */
const DRAFT_LINK_TOOLS = new Set(["gmail_create_draft", "gmail_update_draft"]);

type Answer = { content: Array<{ type: string; text?: string }> };

/** A draft tool's answer with its `gmail_url` naming the account the call ran
 * as, in place of the `/u/0/` link the handler wrote. Same key, same place,
 * same type. Unchanged when the gateway named no account, for any other tool,
 * and for an answer whose link is not the one the handler writes. */
export function accountLink<T extends Answer>(tool: string, answer: T, context: CallContext): T {
  if (!DRAFT_LINK_TOOLS.has(tool) || !context.account) return answer;
  const first = answer.content[0];
  if (first?.type !== "text" || typeof first.text !== "string") return answer;
  let parsed: { gmail_url?: unknown; message?: { id?: unknown } };
  try {
    parsed = JSON.parse(first.text);
  } catch {
    return answer;
  }
  const messageId = typeof parsed?.message?.id === "string" ? parsed.message.id : "";
  if (parsed?.gmail_url !== draftLink(messageId)) return answer;
  return withFields(answer, { gmail_url: draftLink(messageId, context.account) }) ?? answer;
}

/** The tools whose answer names the account in this step. Every Google tool
 * may follow later; the header is already sent for every call. */
const ACCOUNT_ECHO_TOOLS = new Set(["drive_search"]);

/** What the answer gains: the account, and when it was the default chosen
 * over others, a flag and a sentence. Empty when nothing applies. */
export function accountEcho(tool: string, context: CallContext): Record<string, unknown> {
  if (!ACCOUNT_ECHO_TOOLS.has(tool) || !context.account) return {};
  const { account, otherAccounts } = context;
  if (!otherAccounts) return { account };
  const others =
    otherAccounts === 1 ? "1 other Google account is connected" : `${otherAccounts} other Google accounts are connected`;
  return {
    account,
    account_defaulted: true,
    account_note: `No account was named, so this searched ${account}, the default; ${others}. Pass account to search another.`,
  };
}
