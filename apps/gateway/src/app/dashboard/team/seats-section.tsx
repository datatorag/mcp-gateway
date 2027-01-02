"use client";

import { useContext, useEffect, useId, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { SeatInterval, SeatPreview } from "@/gateway/billing/seat-purchase";
import { isStripeHostedUrl } from "@/lib/stripe-hosted-url";
import { money } from "@/lib/money";
import { TEAM_COPY } from "./team-copy";
import { day, PageContext, Refusal, Section, send, useWrite, type Team } from "./team-parts";

const COPY = TEAM_COPY.seats;
/** Stripe's event is here within seconds of the payment. */
const REREAD_MS = 3_000;
const REREADS = 10;

/**
 * The team's seats: what admins see of them, and what the owner can do.
 *
 * Nothing is here for a team without seats until they are for sale, and then
 * for its owner only. The server decides both (`gateway/organizations/view.ts`).
 */
export function SeatsSection({ team }: { team: Team }) {
  const { seats, mayBuySeats } = team;
  if (!seats) return mayBuySeats ? <BuySeats team={team} /> : null;
  const { billing } = seats;
  return (
    <Section title={COPY.title}>
      <div className="space-y-2 text-sm text-foreground">
        <p>
          <span>{COPY.summary(seats.paid, seats.open)}</span>
          {billing?.renewsAt && !billing.endsAt && !billing.pastDue && <span> {COPY.renews(day(billing.renewsAt))}</span>}
        </p>
        {billing?.pastDue && <p role="alert">{COPY.pastDue}</p>}
        {billing?.endsAt && <p>{COPY.ends(day(billing.endsAt))}</p>}
        {billing && seats.without > 0 && <p>{COPY.without(seats.without)}</p>}
      </div>
      {mayBuySeats && <ChangeSeats team={team} paid={seats.paid} open={seats.open} pastDue={billing?.pastDue ?? false} />}
    </Section>
  );
}

/** Sends the browser to an address of Stripe's, and to no other. */
function useStripePage() {
  const { busy, error, run } = useWrite();
  const [leaving, setLeaving] = useState(false);
  const go = (path: string, body?: object) =>
    run(
      () => send<{ url: string }>("POST", path, body),
      ({ url }) => {
        if (!isStripeHostedUrl(url)) return;
        setLeaving(true);
        window.location.assign(url);
      }
    );
  return { busy: busy || leaving, error, go };
}

function BuySeats({ team }: { team: Team }) {
  const people = team.members.length;
  const [seats, setSeats] = useState(String(people));
  const [interval, setInterval] = useState<SeatInterval>("monthly");
  const { busy, error, go } = useStripePage();
  const id = useId();
  const [bought] = useState(() => new URLSearchParams(window.location.search).get("seats") === "bought");
  const { reread } = useContext(PageContext);

  useEffect(() => {
    if (!bought) return;
    let left = REREADS;
    const timer = window.setInterval(() => {
      if (left-- <= 0) window.clearInterval(timer);
      else void reread();
    }, REREAD_MS);
    return () => window.clearInterval(timer);
  }, [bought, reread]);

  // Not the form: paying a second time is what it would invite.
  if (bought) {
    return (
      <Section title={COPY.title}>
        <p role="status" className="text-sm text-foreground">
          {COPY.bought}
        </p>
      </Section>
    );
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void go(`/${team.id}/seats`, { seats: Number(seats), interval });
  }
  return (
    <Section title={COPY.title}>
      <div className="space-y-1 text-sm text-muted-foreground">
        <p>{COPY.intro}</p>
        <p>{COPY.atLeast(people)}</p>
      </div>
      <form onSubmit={submit} noValidate className="flex flex-wrap items-end gap-3">
        <Count id={`${id}-seats`} label={COPY.number} value={seats} min={people} onChange={setSeats} />
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-interval`}>{COPY.billed}</Label>
          <select
            id={`${id}-interval`}
            value={interval}
            onChange={(e) => setInterval(e.target.value as SeatInterval)}
            className="h-8 rounded-lg border border-input bg-background px-2.5 text-sm text-foreground"
          >
            <option value="monthly">{COPY.monthly}</option>
            <option value="yearly">{COPY.yearly}</option>
          </select>
        </div>
        <Button type="submit" disabled={busy}>
          <span>{COPY.buy}</span>
        </Button>
      </form>
      <Refusal text={error} />
    </Section>
  );
}

function Count(props: { id: string; label: string; value: string; min: number; max?: number; onChange: (value: string) => void }) {
  return (
    <div className="w-24 space-y-1.5">
      <Label htmlFor={props.id}>{props.label}</Label>
      <Input
        id={props.id}
        type="number"
        inputMode="numeric"
        min={props.min}
        max={props.max}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
      />
    </div>
  );
}

type Asking = { what: "add" | "remove"; preview?: SeatPreview; n?: number };

function ChangeSeats({ team, paid, open, pastDue }: { team: Team; paid: number; open: number; pastDue: boolean }) {
  const [asking, setAsking] = useState<Asking | null>(null);
  const [typed, setTyped] = useState("1");
  const { busy, error, run, forget } = useWrite();
  const portal = useStripePage();
  const id = useId();
  const path = `/${team.id}/seats`;

  function start(what: Asking["what"]) {
    forget();
    setTyped("1");
    setAsking({ what });
  }
  function close() {
    forget();
    setAsking(null);
  }

  /** The number is typed: ask about it, with the amount for more of them. */
  function choose(event: FormEvent) {
    event.preventDefault();
    const n = Number(typed);
    if (asking?.what === "remove") {
      setAsking({ what: "remove", n });
      return;
    }
    void run(
      () => send<SeatPreview>("POST", `${path}/preview`, { from: paid, to: paid + n }),
      (preview) => setAsking({ what: "add", n, preview })
    );
  }
  function change() {
    const { what, n = 0, preview } = asking!;
    const to = what === "add" ? paid + n : paid - n;
    void run(() => send("PATCH", path, { from: paid, to, at: preview?.at }), () => setAsking(null));
  }

  if (!asking) {
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          {!pastDue && (
            <Button variant="outline" size="sm" onClick={() => start("add")}>
              <span>{COPY.add}</span>
            </Button>
          )}
          {open > 0 && (
            <Button variant="outline" size="sm" onClick={() => start("remove")}>
              <span>{COPY.remove}</span>
            </Button>
          )}
          <Button variant="outline" size="sm" disabled={portal.busy} onClick={() => portal.go(`${path}/portal`)}>
            <span>{COPY.portal}</span>
          </Button>
        </div>
        <Refusal text={portal.error} />
      </div>
    );
  }
  const { what, n, preview } = asking;
  if (n === undefined) {
    return (
      <form onSubmit={choose} className="flex flex-wrap items-end gap-3">
        <Count
          id={id}
          label={COPY.howMany}
          value={typed}
          min={1}
          max={what === "remove" ? open : undefined}
          onChange={setTyped}
        />
        <Button type="submit" size="sm" disabled={busy}>
          <span>{COPY.next}</span>
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={close}>
          <span>{COPY.no}</span>
        </Button>
        <Refusal text={error} />
      </form>
    );
  }
  return (
    <div className="space-y-2" data-seats-ask="">
      <p className="text-sm text-foreground">
        {preview
          ? COPY.addAsk(
              n,
              money(preview.dueNow, preview.currency),
              paid + n,
              preview.each === null ? null : money(preview.each, preview.currency),
              preview.interval
            )
          : COPY.removeAsk(n)}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={busy} onClick={change}>
          <span>{what === "add" ? COPY.addYes : COPY.removeYes}</span>
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={close}>
          <span>{COPY.no}</span>
        </Button>
        <Refusal text={error} />
      </div>
    </div>
  );
}
