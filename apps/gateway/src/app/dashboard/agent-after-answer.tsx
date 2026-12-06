"use client";

import { useEffect, useState } from "react";
import posthog from "posthog-js";
import { X } from "lucide-react";
import { EVENTS } from "@/lib/analytics";
import { AddToAgent } from "@/components/add-to-agent";
import { isToolPart, toolPartName, type PlaygroundMessage } from "./playground-presentation";

/**
 * The ask after the first useful answer (SCRUM-518). The Agent page's empty
 * state carries the "Add to your agent" block, and it leaves the moment a
 * conversation starts, which is before the user has seen DataToRAG work.
 * This card comes after the first answer in which one of their connected
 * tools ran, below the conversation, and stays until their own agent is
 * connected or they close it. The Agent itself is not told to bring it up.
 */

/** The card's own words; the block inside it has its own. */
export const AFTER_ANSWER_COPY = {
  title: "Use DataToRAG in your own agent",
  body: "The tools you just used work the same way in the agent you already use.",
  dismiss: "Dismiss",
} as const;

/** Closed in this browser, when. A nudge, not an account setting: the
 * browser is where the pick of client is remembered too (`PICK_KEY`), and a
 * column would need a migration and a route for a line of copy. */
export const AFTER_ANSWER_DISMISSED_KEY = "dtr-after-answer-card-dismissed";

/** A connector tool's name is `<plugin>__<tool>`; the Agent's own helpers
 * (`request_connection` and the like) have no separator and are not an
 * answer from the user's data. */
const CONNECTOR_TOOL_SEPARATOR = "__";

/** Whether an answer has finished in which a connector tool ran (an output
 * or an error came back; a call still waiting for approval has not run).
 * The last message is finished only once the stream is (`complete`); any
 * earlier one already is. */
export function answeredWithTool(messages: readonly PlaygroundMessage[], complete: boolean): boolean {
  return messages.some((message, i) => {
    if (message.role !== "assistant") return false;
    if (i === messages.length - 1 && !complete) return false;
    return message.parts.some(
      (part) =>
        isToolPart(part) &&
        toolPartName(part).includes(CONNECTOR_TOOL_SEPARATOR) &&
        (part.state === "output-available" || part.state === "output-error")
    );
  });
}

type Status = { agentConnected?: boolean; agentClientNames?: string[] };

export function AfterAnswerAgentCard({ show }: { show: boolean }) {
  // null until read after mount, so the first paint matches the server's.
  const [dismissed, setDismissed] = useState<boolean | null>(null);
  // undefined: not read yet. null: the read failed, which claims nothing,
  // so the card shows.
  const [status, setStatus] = useState<Status | null | undefined>(undefined);

  useEffect(() => {
    try {
      setDismissed(localStorage.getItem(AFTER_ANSWER_DISMISSED_KEY) !== null);
    } catch {
      setDismissed(false);
    }
  }, []);

  const wanted = show && dismissed === false;
  const needsStatus = wanted && status === undefined;

  useEffect(() => {
    if (!needsStatus) return;
    let live = true;
    void fetch("/api/setup/status")
      .then((res) => (res.ok ? (res.json() as Promise<Status>) : null))
      .catch(() => null)
      .then((data) => {
        if (live) setStatus(data);
      });
    return () => {
      live = false;
    };
  }, [needsStatus]);

  if (!wanted || status === undefined || status?.agentConnected) return null;

  function dismiss() {
    setDismissed(true);
    try {
      localStorage.setItem(AFTER_ANSWER_DISMISSED_KEY, new Date().toISOString());
    } catch {
      // A browser that will not remember closes it for this page only.
    }
    posthog.capture(EVENTS.ADD_TO_AGENT_DISMISSED, { placement: "after_first_answer" });
  }

  return (
    <div data-after-answer-card="" className="mt-5 rounded-xl border border-border bg-secondary/30 p-3 sm:p-4">
      <div className="mb-2 flex items-start justify-between gap-2">
        <div>
          <h2 className="font-display text-sm font-bold text-foreground">{AFTER_ANSWER_COPY.title}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{AFTER_ANSWER_COPY.body}</p>
        </div>
        <button
          type="button"
          aria-label={AFTER_ANSWER_COPY.dismiss}
          title={AFTER_ANSWER_COPY.dismiss}
          onClick={dismiss}
          className="-mr-1 -mt-1 shrink-0 rounded-md p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>
      <AddToAgent
        placement="after_first_answer"
        layout="compact"
        signedIn
        heading={false}
        connectedClientNames={status?.agentClientNames ?? []}
        className="border-0 bg-transparent p-0 sm:p-0"
      />
    </div>
  );
}
