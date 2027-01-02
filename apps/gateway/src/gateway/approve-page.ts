import { escapeHtml } from "../lib/escape-html";
import { standalonePage } from "./standalone-page";
import { titleOf } from "./held-call-view";
import type { HeldView } from "./held-calls";

/** The pages' words, in one place for review. */
export const APPROVE_COPY = {
  lead: (client: string | null) => `${client ?? "Your agent"} asked to do this. It waits for your answer.`,
  warn: "Check who it goes to and what it says. An email or a document can trick an agent into asking for this.",
  account: "From the account",
  yes: "Approve once",
  no: "Do not do this",
  approvedTitle: "Approved",
  approvedBody: "Go back to your agent and tell it to go on. This works once, for exactly this, in the next ten minutes.",
  deniedTitle: "Not approved",
  deniedBody: "Nothing was sent or changed.",
  goneTitle: "There is nothing to approve here",
  goneBody: "It was answered already, or more than ten minutes passed. If you still want it, ask your agent again.",
} as const;

export function renderApprove(view: HeldView, action: string): string {
  const line = (label: string, value: string) =>
    `<p style="margin-bottom:4px;font-size:13px">${escapeHtml(label)}</p><div style="white-space:pre-wrap;max-height:260px;overflow:auto;margin-bottom:16px">${escapeHtml(value)}</div>`;
  return standalonePage(
    titleOf(view.tool),
    `<p>${escapeHtml(APPROVE_COPY.lead(view.client))} ${escapeHtml(APPROVE_COPY.warn)}</p>
    ${view.account ? line(APPROVE_COPY.account, view.account) : ""}
    ${view.lines.map(({ label, value }) => line(label, value)).join("\n    ")}
    <form method="post" action="${escapeHtml(action)}/no" style="margin-bottom:10px">
      <button type="submit">${escapeHtml(APPROVE_COPY.no)}</button>
    </form>
    <form method="post" action="${escapeHtml(action)}/yes">
      <button type="submit" style="background:transparent;color:inherit">${escapeHtml(APPROVE_COPY.yes)}</button>
    </form>`
  );
}

const plain = (title: string, body: string) => standalonePage(title, `<p>${escapeHtml(body)}</p>`);
export const renderAnswered = (yes: boolean): string =>
  yes ? plain(APPROVE_COPY.approvedTitle, APPROVE_COPY.approvedBody) : plain(APPROVE_COPY.deniedTitle, APPROVE_COPY.deniedBody);
export const renderNothingToApprove = (): string => plain(APPROVE_COPY.goneTitle, APPROVE_COPY.goneBody);
