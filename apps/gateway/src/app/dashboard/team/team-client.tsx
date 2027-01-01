"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import type { OrganizationRole } from "@datatorag-mcp/db";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { mayManage } from "@/gateway/organizations/rank";
import type { TeamsView } from "@/gateway/organizations/view";
import { patchCurrentUser } from "@/lib/use-current-user";
import { ROLE_LABEL, TEAM_COPY } from "./team-copy";

/** What a type is once it has been through JSON. */
type Wire<T> = T extends Date
  ? string
  : T extends (infer U)[]
    ? Wire<U>[]
    : T extends object
      ? { [K in keyof T]: Wire<T[K]> }
      : T;
type View = Wire<TeamsView>;
type Team = View["teams"][number];
type Member = Team["members"][number];
type Waiting = NonNullable<View["waiting"]>[number];
type Sent = { inviteId: string; address: string; url: string; emailed: boolean };
/** A refusal, and whether it can mean that this page is out of date. */
type Refused = { error: string; stale: boolean };

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** One write. A refusal's words are the server's; anything else is ours. */
async function send<T>(method: "POST" | "DELETE", path: string, body?: object): Promise<{ data: T } | Refused> {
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
const PageContext = createContext<{
  /** Reads the page again. */
  reread: () => Promise<void>;
  /** The number of the last read begun. */
  now: () => number;
  /** Whether an invitation sent at `now()` is still open. It is until a read
   * begun after it says otherwise. */
  isOpen: (inviteId: string, sentAt: number) => boolean;
}>({ reread: async () => {}, now: () => 0, isOpen: () => true });

/**
 * The Team page: for whoever may create a team, and for anyone in one.
 *
 * `ph-no-capture` is on all of it. The page is other people's names and
 * addresses, and a link that carries a token, and none of that belongs in a
 * recording or a click event. What people do here is counted by the routes.
 *
 * After every write, and after a refusal that can mean the page is out of
 * date, it is read again from the server, so what it shows next is what the
 * server holds. Reads are numbered: an older one that arrives last is dropped.
 */
export function TeamClient() {
  const router = useRouter();
  const [read, setRead] = useState<{ view: View; at: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const begun = useRef(0);

  const reread = useCallback(async () => {
    const at = ++begun.current;
    try {
      const res = await fetch("/api/teams");
      if (res.status === 404) {
        // They left, or were removed from, their last team.
        patchCurrentUser({ seesTeams: false });
        router.replace("/dashboard");
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      const view = (await res.json()) as View;
      setRead((last) => (last && last.at > at ? last : { view, at }));
      if (at === begun.current) setFailed(false);
    } catch {
      if (at === begun.current) setFailed(true);
    }
  }, [router]);

  useEffect(() => {
    void reread();
  }, [reread]);

  const page = useMemo(() => {
    const open = new Set([
      ...(read?.view.teams.flatMap((team) => team.invites ?? []).map((invite) => invite.id) ?? []),
      ...(read?.view.waiting?.map((team) => team.inviteId) ?? []),
    ]);
    return {
      reread,
      now: () => begun.current,
      isOpen: (inviteId: string, sentAt: number) => !read || read.at <= sentAt || open.has(inviteId),
    };
  }, [read, reread]);
  const view = read?.view ?? null;

  return (
    <PageContext.Provider value={page}>
      <div className="ph-no-capture space-y-8 [overflow-wrap:anywhere]">
        <h1 className="font-display text-2xl font-bold text-foreground">{TEAM_COPY.title}</h1>
        {failed && (
          <p role="alert" className="text-sm text-warning-foreground">
            {view === null ? TEAM_COPY.wentWrong : TEAM_COPY.outOfDate}
          </p>
        )}
        {view === null ? (
          !failed && <Skeleton className="h-40 w-full" />
        ) : (
          <>
            {view.teams.map((team) => (
              <TeamSection key={team.id} team={team} me={view.userId} />
            ))}
            {view.waiting && view.waiting.length > 0 && (
              <Section title={TEAM_COPY.waitingTitle}>
                {view.waiting.map((team) => (
                  <WaitingRow key={team.id} team={team} />
                ))}
              </Section>
            )}
            {view.canCreate && <CreateTeam />}
          </>
        )}
      </div>
    </PageContext.Provider>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      <Card className="mt-3">
        <CardContent className="space-y-4">{children}</CardContent>
      </Card>
    </section>
  );
}

function TeamSection({ team, me }: { team: Team; me: string }) {
  const manages = team.role !== "member";
  return (
    <section className="space-y-6" data-team="">
      <h2 className="font-display text-base font-bold text-foreground">{team.name}</h2>
      {!manages && <p className="text-sm text-muted-foreground">{TEAM_COPY.memberNote}</p>}
      <Section title={TEAM_COPY.members}>
        <Table>
          <TableHeader className="hidden sm:table-header-group">
            <TableRow>
              <TableHead>{TEAM_COPY.columns.name}</TableHead>
              <TableHead>{TEAM_COPY.columns.role}</TableHead>
              <TableHead>{TEAM_COPY.columns.joined}</TableHead>
              {manages && (
                <>
                  <TableHead className="text-right">{TEAM_COPY.columns.toolCalls}</TableHead>
                  <TableHead className="text-right">{TEAM_COPY.columns.agentRuns}</TableHead>
                </>
              )}
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {team.members.map((member) => (
              <MemberRows key={member.userId} team={team} member={member} isMe={member.userId === me} />
            ))}
          </TableBody>
        </Table>
        {manages && <p className="text-xs text-muted-foreground">{TEAM_COPY.totals}</p>}
      </Section>
      {manages && (
        <Section title={TEAM_COPY.pending}>
          {team.invites?.map((invite) => (
            <div key={invite.id} className="flex flex-wrap items-start justify-between gap-2" data-invite="">
              <div className="min-w-0 flex-1 basis-56">
                <p className="text-sm text-foreground">{invite.address}</p>
                <p className="text-xs text-muted-foreground">
                  <span>{ROLE_LABEL[invite.role]}</span>
                  <span aria-hidden="true">{" \u00b7 "}</span>
                  <Expiry at={invite.expiresAt} />
                  {invite.invitedBy && (
                    <>
                      <span aria-hidden="true">{" \u00b7 "}</span>
                      <span>{TEAM_COPY.invitedBy(invite.invitedBy)}</span>
                    </>
                  )}
                </p>
              </div>
              {mayManage(team.role, invite.role) && (
                <CancelInvite path={`/${team.id}/invites/${invite.id}`} />
              )}
            </div>
          ))}
          <InviteForm team={team} />
        </Section>
      )}
    </section>
  );
}

function Expiry({ at }: { at: string }) {
  return <span>{Date.parse(at) <= Date.now() ? TEAM_COPY.expired : TEAM_COPY.expires(day(at))}</span>;
}

/** On a phone a row is a block of labeled values: as a table, its columns
 * would leave a name one letter wide. */
const STACKED_ROW = "block py-2 sm:table-row sm:py-0";
const STACKED_CELL = "flex justify-between gap-4 py-1 sm:table-cell sm:py-2";

function Column({ name }: { name: string }) {
  return <span className="text-muted-foreground sm:hidden">{name}</span>;
}

/** The person's row and, while they are asked about it, the question under it. */
function MemberRows(props: { team: Team; member: Member; isMe: boolean }) {
  const { team, member, isMe } = props;
  const [asking, setAsking] = useState(false);
  const { busy, error, run, forget } = useWrite();
  const offered = isMe ? member.role !== "owner" : mayManage(team.role, member.role);
  const manages = team.role !== "member";
  const question = isMe
    ? (member.hasSeat ? TEAM_COPY.leaveAskSeat : TEAM_COPY.leaveAsk)(team.name)
    : (member.hasSeat ? TEAM_COPY.removeAskSeat : TEAM_COPY.removeAsk)(member.email, team.name, team.role);
  function close() {
    setAsking(false);
    forget();
  }
  return (
    <>
      <TableRow data-member="" className={STACKED_ROW}>
        <TableCell className="block whitespace-normal sm:table-cell">
          {member.name && <p className="text-sm text-foreground">{member.name}</p>}
          <p className="text-xs text-muted-foreground">{member.email}</p>
        </TableCell>
        <TableCell className={STACKED_CELL}>
          <Column name={TEAM_COPY.columns.role} />
          <span>{ROLE_LABEL[member.role]}</span>
        </TableCell>
        <TableCell className={STACKED_CELL}>
          <Column name={TEAM_COPY.columns.joined} />
          <span>{day(member.joinedAt)}</span>
        </TableCell>
        {manages && (
          <>
            <TableCell className={`${STACKED_CELL} tabular-nums sm:text-right`}>
              <Column name={TEAM_COPY.columns.toolCalls} />
              <span>{(member.toolCalls ?? 0).toLocaleString()}</span>
            </TableCell>
            <TableCell className={`${STACKED_CELL} tabular-nums sm:text-right`}>
              <Column name={TEAM_COPY.columns.agentRuns} />
              <span>{(member.agentRuns ?? 0).toLocaleString()}</span>
            </TableCell>
          </>
        )}
        <TableCell className={offered && !asking ? "block sm:table-cell sm:text-right" : "hidden sm:table-cell"}>
          {offered && !asking && (
            <Button variant="ghost" size="xs" className="-ml-2 text-muted-foreground sm:ml-0" onClick={() => setAsking(true)}>
              <span>{isMe ? TEAM_COPY.leave : TEAM_COPY.remove}</span>
            </Button>
          )}
        </TableCell>
      </TableRow>
      {asking && (
        <TableRow className={STACKED_ROW}>
          <TableCell colSpan={manages ? 6 : 4} className="block whitespace-normal sm:table-cell">
            <p className="text-sm text-foreground">
              {question}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="xs"
                disabled={busy}
                onClick={() => run(() => send("DELETE", `/${team.id}/members/${member.userId}`), () => setAsking(false))}
              >
                <span>{isMe ? TEAM_COPY.leave : TEAM_COPY.remove}</span>
              </Button>
              <Button variant="ghost" size="xs" disabled={busy} onClick={close}>
                <span>{isMe ? TEAM_COPY.stay : TEAM_COPY.keep}</span>
              </Button>
              <Refusal text={error} />
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

function CancelInvite({ path }: { path: string }) {
  const { busy, error, run } = useWrite();
  return (
    <div className="flex items-center gap-2">
      <Refusal text={error} />
      <Button
        variant="ghost"
        size="xs"
        className="text-muted-foreground"
        disabled={busy}
        onClick={() => run(() => send("DELETE", path))}
      >
        <span>{TEAM_COPY.cancelInvite}</span>
      </Button>
    </div>
  );
}

function InviteForm({ team }: { team: Team }) {
  const [role, setRole] = useState<OrganizationRole>("member");
  const roles = (["member", "admin"] as const).filter((r) => mayManage(team.role, r));
  const id = useId();
  return (
    <InviteBy
      label={TEAM_COPY.email}
      button={TEAM_COPY.invite}
      send={(email) => send<Sent>("POST", `/${team.id}/invites`, { email, role })}
     
    >
      {roles.length > 1 && (
        <div className="space-y-1.5">
          <Label htmlFor={id}>{TEAM_COPY.role}</Label>
          <select
            id={id}
            value={role}
            onChange={(e) => setRole(e.target.value as OrganizationRole)}
            className="h-8 rounded-lg border border-input bg-background px-2.5 text-sm text-foreground"
          >
            {roles.map((r) => (
              <option key={r} value={r}>
                {ROLE_LABEL[r]}
              </option>
            ))}
          </select>
        </div>
      )}
    </InviteBy>
  );
}

function WaitingRow({ team }: { team: Waiting }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-3" data-waiting="">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-sm font-medium text-foreground">{team.name}</p>
          <p className="text-xs text-muted-foreground">
            <span>{team.address ? TEAM_COPY.waiting(team.address) : TEAM_COPY.noOwner}</span>
            {team.expiresAt && (
              <>
                <span aria-hidden="true">{" \u00b7 "}</span>
                <Expiry at={team.expiresAt} />
              </>
            )}
          </p>
        </div>
        {!open && (
          <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => setOpen(true)}>
            <span>{TEAM_COPY.otherOwner}</span>
          </Button>
        )}
      </div>
      {open && (
        <InviteBy
          label={TEAM_COPY.ownerEmail}
          button={TEAM_COPY.invite}
          send={(ownerEmail) => send<Sent>("POST", `/${team.id}/owner-invite`, { ownerEmail })}
         
        />
      )}
    </div>
  );
}

function CreateTeam() {
  const [name, setName] = useState("");
  const id = useId();
  return (
    <Section title={TEAM_COPY.create}>
      <p className="text-sm text-muted-foreground">{TEAM_COPY.intro}</p>
      <InviteBy
        label={TEAM_COPY.ownerEmail}
        button={TEAM_COPY.create}
        send={(ownerEmail) => send<Sent>("POST", "", { name, ownerEmail })}
        onSent={() => setName((now) => (now === name ? "" : now))}
       
      >
        <div className="min-w-0 flex-1 basis-48 space-y-1.5">
          <Label htmlFor={id}>{TEAM_COPY.teamName}</Label>
          <Input id={id} value={name} onChange={(e) => setName(e.target.value)} required />
        </div>
      </InviteBy>
    </Section>
  );
}

/** An address, whatever else the form asks (`children`, before it), and what
 * came of sending it. */
function InviteBy(props: {
  label: string;
  button: string;
  send: (address: string) => Promise<{ data: Sent } | Refused>;
  onSent?: () => void;
  children?: ReactNode;
}) {
  const [address, setAddress] = useState("");
  const [sent, setSent] = useState<{ invite: Sent; at: number } | null>(null);
  const { busy, error, run } = useWrite();
  const page = useContext(PageContext);
  const id = useId();

  function submit(event: FormEvent) {
    event.preventDefault();
    void run(
      () => props.send(address),
      (result) => {
        setSent({ invite: result, at: page.now() });
        // Unless the next one was typed while this one was sending.
        setAddress((now) => (now === address ? "" : now));
        props.onSent?.();
      }
    );
  }

  return (
    <div className="space-y-3">
      {/* noValidate: the server says what is wrong with an address, in words. */}
      <form onSubmit={submit} noValidate className="flex flex-wrap items-end gap-3">
        {props.children}
        <div className="min-w-0 flex-1 basis-56 space-y-1.5">
          <Label htmlFor={id}>{props.label}</Label>
          <Input
            id={id}
            type="email"
            autoComplete="off"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
        </div>
        <Button type="submit" disabled={busy}>
          <span>{props.button}</span>
        </Button>
      </form>
      <Refusal text={error} />
      {sent && page.isOpen(sent.invite.inviteId, sent.at) && <SentNote key={sent.invite.url} sent={sent.invite} />}
    </div>
  );
}

function SentNote({ sent }: { sent: Sent }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(sent.url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  return (
    <div role="status" className="space-y-2 text-sm text-foreground" data-sent="">
      <p>{sent.emailed ? TEAM_COPY.sent(sent.address) : TEAM_COPY.notSent(sent.address)}</p>
      <Button variant="outline" size="xs" onClick={copy}>
        <span>{copied ? TEAM_COPY.copied : TEAM_COPY.copy}</span>
      </Button>
      {/* Only where the browser refuses to copy: then it can be picked by hand. */}
      {copied === false && <p className="font-mono text-xs text-muted-foreground">{sent.url}</p>}
    </div>
  );
}

function Refusal({ text }: { text: string | null }) {
  if (text === null) return null;
  return (
    <p role="alert" className="text-sm text-warning-foreground">
      {text}
    </p>
  );
}

/** Runs one write at a time and keeps its refusal. The page is read again
 * once it went through, or when the refusal can mean the page is stale. */
function useWrite() {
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
