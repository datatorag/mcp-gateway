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
 *   X-DataToRAG-Account          the address, percent-encoded
 *   X-DataToRAG-Other-Accounts   sent only when the call named no account and
 *                                other Google accounts are connected
 */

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
