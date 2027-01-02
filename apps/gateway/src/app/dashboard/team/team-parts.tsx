"use client";

/** What the parts of the Team page share. */
import { createContext, useContext, useState, type ReactNode } from "react";
import { Card, CardContent } from "@/components/ui/card";
import type { TeamsView } from "@/gateway/organizations/view";
import { TEAM_COPY } from "./team-copy";

/** What a type is once it has been through JSON. */
type Wire<T> = T extends Date
  ? string
  : T extends (infer U)[]
    ? Wire<U>[]
    : T extends object
      ? { [K in keyof T]: Wire<T[K]> }
      : T;
export type View = Wire<TeamsView>;
export type Team = View["teams"][number];
export type Member = Team["members"][number];
export type Waiting = NonNullable<View["waiting"]>[number];
/** A refusal, and whether it can mean that this page is out of date. */
export type Refused = { error: string; stale: boolean };

export const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** One write. A refusal's words are the server's; anything else is ours. */
export async function send<T>(method: "POST" | "PATCH" | "DELETE", path: string, body?: object): Promise<{ data: T } | Refused> {
  try {
    const res = await fetch(`/api/teams${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    const data = (await res.json()) as T & { error?: string; code?: string };
    if (res.ok) return { data };
    const words = data.code === "not_found" ? TEAM_COPY.gone : data.code && data.error;
    // A 400 is about what was typed, and a 429 about how often. Anything else
    // may be about what changed.
    return { error: words || TEAM_COPY.wentWrong, stale: res.status !== 400 && res.status !== 429 };
  } catch {
    return { error: TEAM_COPY.wentWrong, stale: true };
  }
}

/** What every part of the page asks of the whole of it. */
export const PageContext = createContext<{
  /** Reads the page again. */
  reread: () => Promise<void>;
  /** The number of the last read begun. */
  now: () => number;
  /** Whether an invitation sent at `now()` is still open. It is until a read
   * begun after it says otherwise. */
  isOpen: (inviteId: string, sentAt: number) => boolean;
}>({ reread: async () => {}, now: () => 0, isOpen: () => true });

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      <Card className="mt-3">
        <CardContent className="space-y-4">{children}</CardContent>
      </Card>
    </section>
  );
}

export function Refusal({ text }: { text: string | null }) {
  if (text === null) return null;
  return (
    <p role="alert" className="text-sm text-warning-foreground">
      {text}
    </p>
  );
}

/** Runs one write at a time and keeps its refusal. The page is read again
 * once it went through, or when the refusal can mean the page is stale. */
export function useWrite() {
  const { reread } = useContext(PageContext);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run<T>(write: () => Promise<{ data: T } | Refused>, done?: (data: T) => void) {
    setBusy(true);
    setError(null);
    const result = await write();
    if ("error" in result) setError(result.error);
    else done?.(result.data);
    if (!("error" in result) || result.stale) await reread();
    setBusy(false);
  }
  return { busy, error, run, forget: () => setError(null) };
}
