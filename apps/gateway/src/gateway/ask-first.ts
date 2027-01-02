import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { getEnv } from "@datatorag-mcp/config";
import type { Database } from "@datatorag-mcp/db";
import { ASKED_FIRST, cannotBeShown, waitsForUser } from "./ask-first-rule";
import { asksFirst } from "./ask-first-setting";
import { askOrGo, heldCallKey, MAX_HELD_PER_USER } from "./held-calls";
import { readPointedAt, viewOf, type ReadTool } from "./held-call-view";
import { readOwnAddresses } from "./own-addresses";
import { cleanClientName } from "./untrusted-text";

/** What the agent is told. Drafts, in this one place. */
export const ASK_FIRST_COPY = {
  waiting: (url: string) =>
    `Not done yet. The user chose to approve this first. Give them this link: ${url}\nWhen they say they approved it, make the same call again with exactly the same arguments. The link works for ten minutes. Nothing was sent or changed.`,
  denied: "Not done. The user was asked and said no. Nothing was sent or changed. Do not try it again or another way.",
  full: `Not done. ${MAX_HELD_PER_USER} calls already wait for the user's approval. Nothing was sent or changed. Ask the user to answer those first.`,
  unreadable:
    "Not done. The user chose to approve this first, and a draft or a file it would send could not be read to show it to them. Nothing was sent or changed.",
  "reply-recipients":
    "Not done. The user chose to approve this first, and has to see who it goes to. Make the call again with expected_to naming every address the reply will reach. Nothing was sent or changed.",
  "raw-send":
    "Not done. The user chose to approve mail first, and a raw Gmail send cannot be shown to them. Use gmail_send, or gmail_send_draft for a stored draft. Nothing was sent or changed.",
} as const;

/** Whether the setting exists for anybody. One switch, `ASK_FIRST`, off by
 * default. Off, no call waits, whatever a user's row says. */
export const askFirstOn = (): boolean => getEnv().ASK_FIRST === true;

/**
 * The answer for a call that waits for the user, or null when it may go now:
 * the setting is off, the call is not one that waits, or the user has said
 * yes to exactly this call, which spends the yes.
 *
 * It throws when the setting cannot be read, and the caller then sends
 * nothing.
 */
export async function holdForUser(call: {
  db: Database;
  userId: string;
  tool: string;
  args: Record<string, unknown>;
  account: string | null;
  clientName: string | null;
  baseUrl: string;
  read: ReadTool;
}): Promise<CallToolResult | null> {
  const { db, userId, tool, args, account } = call;
  if (!askFirstOn() || !ASKED_FIRST.has(tool) || !(await asksFirst(db, userId))) return null;
  if (!waitsForUser(tool, args, await readOwnAddresses(db, userId))) return null;

  const hidden = cannotBeShown(tool, args);
  if (hidden) return refusal(ASK_FIRST_COPY[hidden]);
  const pointed = await readPointedAt(tool, args, call.read);
  if (pointed === "unreadable") return refusal(ASK_FIRST_COPY.unreadable);
  const asked = askOrGo({
    userId,
    key: heldCallKey({ userId, tool, account, args, binding: pointed.binding }),
    view: () => viewOf({ tool, account, client: cleanClientName(call.clientName), args }, pointed.lines),
  });
  if (asked.kind === "go") return null;
  if (asked.kind !== "waiting") return refusal(ASK_FIRST_COPY[asked.kind]);
  const url = `${call.baseUrl}/approve/${asked.token}`;
  return { ...refusal(ASK_FIRST_COPY.waiting(url)), structuredContent: { status: "waiting_for_approval", approval_url: url } };
}

const refusal = (text: string): CallToolResult => ({ content: [{ type: "text", text }], isError: true });
