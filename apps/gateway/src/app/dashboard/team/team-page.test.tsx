// @vitest-environment jsdom

/**
 * The Team page as each role sees it. The server decides what a role is sent
 * and may do (`api/teams/teams.db.test.ts`); here, that the page offers no
 * more than that, asks before it removes anybody, and says what came back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { translatePage } from "@/test-utils/translate-page";

const h = vi.hoisted(() => ({
  replace: vi.fn(),
  patch: vi.fn(),
  session: "u1" as string | null,
  sees: true,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  redirect: (to: string) => { throw new Error(`redirect ${to}`); },
  notFound: () => { throw new Error("not found"); },
}));
const router = { replace: h.replace };
vi.mock("@/lib/use-current-user", () => ({ patchCurrentUser: h.patch }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/session", () => ({ getSessionUserId: async () => h.session }));
vi.mock("@/gateway/organizations/permissions", () => ({ seesTeams: async () => h.sees }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { TeamClient } = await import("./team-client");
const { default: TeamPage } = await import("./page");
const { TEAM_COPY } = await import("./team-copy");

const LINK = "https://gw.example.test/join/tok";
const person = (role: string, over: object = {}) => ({
  userId: role, name: `The ${role}`, email: `${role}@example.test`, role, joinedAt: "2026-12-01T00:00:00.000Z", ...over,
});
const invite = (role: string, expiresAt = "2999-01-01T00:00:00.000Z") => ({
  id: `invite-${role}`, address: `new-${role}@example.test`, role, invitedBy: "owner@example.test", expiresAt,
});

function view(role: "owner" | "admin" | "member") {
  const counts = role === "member" ? {} : { toolCalls: 1234, agentRuns: 5 };
  return {
    userId: role,
    canCreate: false,
    teams: [{
      id: "t1", name: "Acme", role,
      members: ["owner", "admin", "member"].map((r) => person(r, counts)).concat(person("member", { userId: "m2", email: "m2@example.test", ...counts })),
      ...(role === "member" ? {} : { invites: [invite("admin"), invite("member", "2020-01-01T00:00:00.000Z")] }),
    }],
  };
}

let container: HTMLDivElement;
let root: Root;
let answers: { status: number; body: unknown }[];
const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  h.session = "u1";
  h.sees = true;
  fetchMock.mockImplementation(async () => {
    const { status, body } = answers.length > 1 ? answers.shift()! : answers[0];
    return new Response(JSON.stringify(body), { status });
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(...given: { status: number; body: unknown }[]) {
  answers = given;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<TeamClient />));
  return container;
}
const ok = (body: unknown) => ({ status: 200, body });
const buttons = (within: ParentNode = container) => [...within.querySelectorAll("button")].map((b) => b.textContent);
const press = (label: string, within: ParentNode = container) =>
  act(async () => [...within.querySelectorAll("button")].find((b) => b.textContent!.replaceAll("[t] ", "") === label)!.click());
const rows = () => [...container.querySelectorAll("[data-member]")];
async function type(label: string, value: string) {
  const id = [...container.querySelectorAll("label")].find((l) => l.textContent === label)!.htmlFor;
  const field = document.getElementById(id) as HTMLInputElement | HTMLSelectElement;
  const proto = field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}
const submit = () => act(async () => container.querySelector("form")!.requestSubmit());
const lastWrite = () => {
  const [url, init] = fetchMock.mock.calls.filter(([, i]) => i?.method).at(-1)!;
  return [init.method, url, JSON.parse(init.body)];
};

describe("who the page answers", () => {
  it("sends a visitor to sign in, and gives a person teams are not open to a 404", async () => {
    await render(ok(view("owner")));
    h.session = null;
    await expect(TeamPage()).rejects.toThrow("redirect /auth/login");
    h.session = "u1";
    h.sees = false;
    await expect(TeamPage()).rejects.toThrow("not found");
  });
});

describe("what each role is offered", () => {
  it.each([
    ["owner", [[], ["Remove"], ["Remove"], ["Remove"]], 2],
    ["admin", [[], ["Leave team"], ["Remove"], ["Remove"]], 1],
    ["member", [[], [], ["Leave team"], []], 0],
  ] as const)("%s", async (role, perRow, cancellable) => {
    const page = await render(ok(view(role)));
    expect(rows().map((r) => buttons(r))).toEqual(perRow);
    expect(buttons().filter((b) => b === TEAM_COPY.cancelInvite)).toHaveLength(cancellable);
    expect(page.textContent!.includes("1,234")).toBe(role !== "member");
    expect(page.textContent!.includes(TEAM_COPY.totals)).toBe(role !== "member");
    expect(page.textContent!.includes(TEAM_COPY.memberNote)).toBe(role === "member");
    expect(page.querySelector("form") !== null).toBe(role !== "member");
    // Only an owner can give the admin role.
    expect(page.querySelector("select") !== null).toBe(role === "owner");
    expect(page.textContent).not.toContain(TEAM_COPY.create);
  });

  it("an admin sees an admin's invitation, and can cancel only the member's", async () => {
    await render(ok(view("admin")));
    const offered = [...container.querySelectorAll("[data-invite]")].map((r) => [r.querySelector("p")!.textContent, buttons(r)]);
    expect(offered).toEqual([["new-admin@example.test", []], ["new-member@example.test", [TEAM_COPY.cancelInvite]]]);
  });

  it("a person in two teams sees both, each as their role there, and acts on the one they press in", async () => {
    const both = view("owner");
    const other = { ...view("member").teams[0], id: "t2", name: "Globex" };
    other.members[2] = person("owner", { userId: "owner", role: "member" });
    other.members[0] = person("boss", { role: "owner" });
    await render(ok({ ...both, teams: [...both.teams, other] }));
    const [first, second] = [...container.querySelectorAll("[data-team]")];
    expect([first, second].map((t) => t.querySelector("h2")!.textContent)).toEqual(["Acme", "Globex"]);
    expect([first, second].map((t) => t.querySelector("form") !== null)).toEqual([true, false]);
    expect([first, second].map((t) => t.textContent!.includes("1,234"))).toEqual([true, false]);
    expect(buttons(first)).not.toContain(TEAM_COPY.leave);
    await press(TEAM_COPY.leave, second);
    expect(second.textContent).toContain("Leave Globex?");
    await press(TEAM_COPY.leave, [...second.querySelectorAll("tr")].find((r) => r.textContent!.includes(TEAM_COPY.stay))!);
    const [url, init] = fetchMock.mock.calls.filter(([, i]) => i?.method).at(-1)!;
    expect([init.method, url]).toEqual(["DELETE", "/api/teams/t2/members/owner"]);
  });

  it("staff who are in a team see it as their role there, and what staff see", async () => {
    const waiting = [{ id: "w1", name: "Waiting Inc", inviteId: "i1", address: "boss@example.test", expiresAt: "2999-01-01T00:00:00.000Z" }];
    await render(ok({ ...view("member"), canCreate: true, waiting }));
    const [team] = container.querySelectorAll("[data-team]");
    expect(team.textContent).toContain(TEAM_COPY.memberNote);
    expect(team.querySelector("form")).toBeNull();
    expect(container.querySelectorAll("[data-waiting]")).toHaveLength(1);
    expect(buttons()).toContain(TEAM_COPY.create);
  });

  it("says which pending invitations have expired", async () => {
    await render(ok(view("owner")));
    const [open, expired] = [...container.querySelectorAll("[data-invite]")].map((r) => r.textContent);
    expect(open).toContain("Expires ");
    expect(expired).toContain(TEAM_COPY.expired);
  });

  it("staff in no team get the form to create one, and the teams that wait for an owner", async () => {
    const waiting = [
      { id: "w1", name: "Waiting Inc", address: "boss@example.test", expiresAt: "2999-01-01T00:00:00.000Z" },
      { id: "w2", name: "Nobody Ltd", address: null, expiresAt: null },
    ];
    await render(ok({ userId: "s", canCreate: true, teams: [], waiting }));
    const [first, second] = [...container.querySelectorAll("[data-waiting]")].map((r) => r.textContent);
    expect(first).toContain(TEAM_COPY.waiting("boss@example.test"));
    expect(second).toContain(TEAM_COPY.noOwner);
    await type(TEAM_COPY.teamName, "Acme");
    await type(TEAM_COPY.ownerEmail, "owner@example.test");
    await submit();
    expect(lastWrite()).toEqual(["POST", "/api/teams", { name: "Acme", ownerEmail: "owner@example.test" }]);
  });
});

const sent = (emailed: boolean) => ({ status: 201, body: { address: "tom@example.test", url: LINK, emailed, inviteId: "sent" } });
/** The owner's view once the invitation above is in it. */
const withSent = () => {
  const v = view("owner");
  v.teams[0].invites!.push({ ...invite("member"), id: "sent", address: "tom@example.test" });
  return v;
};
const note = () => container.querySelector("[data-sent]")?.textContent ?? null;
const alerts = () => [...container.querySelectorAll("[role=alert]")].map((a) => a.textContent);

describe("inviting", () => {

  it.each([[true, TEAM_COPY.sent], [false, TEAM_COPY.notSent]] as const)(
    "emailed %s: says so, and offers the link to copy without showing it",
    async (emailed, says) => {
      const writeText = vi.fn(async () => {});
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      await render(ok(view("owner")), sent(emailed), ok(withSent()));
      await type(TEAM_COPY.email, "tom@example.test");
      await type(TEAM_COPY.role, "admin");
      await submit();
      expect(lastWrite()).toEqual(["POST", "/api/teams/t1/invites", { email: "tom@example.test", role: "admin" }]);
      expect(container.querySelector("[data-sent]")!.textContent).toContain(says("tom@example.test"));
      expect(container.innerHTML).not.toContain(LINK);
      await press(TEAM_COPY.copy);
      expect(writeText).toHaveBeenCalledExactlyOnceWith(LINK);
      expect(buttons()).toContain(TEAM_COPY.copied);
      expect(container.innerHTML).not.toContain(LINK);
    }
  );

  it("shows the link when the browser refuses to copy it", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: async () => { throw new Error("denied"); } } });
    await render(ok(view("owner")), sent(true), ok(withSent()));
    await submit();
    await press(TEAM_COPY.copy);
    expect(container.textContent).toContain(LINK);
  });

  it("a refusal shows the server's words, and a failure ours", async () => {
    await render(ok(view("owner")), { status: 409, body: { error: "Too many.", code: "team_full" } }, ok(view("owner")), { status: 429, body: { error: "Too many requests" } });
    await submit();
    expect(container.querySelector("[role=alert]")!.textContent).toBe("Too many.");
    await submit();
    expect(container.querySelector("[role=alert]")!.textContent).toBe(TEAM_COPY.wentWrong);
    // Asked too often, it does not ask once more.
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe("after a write", () => {
  it("the note goes with the invitation it is about, however that ended", async () => {
    await render(ok(view("owner")), sent(true), ok(withSent()), ok({ ok: true }), ok(view("owner")));
    await submit();
    expect(note()).toContain("tom@example.test");
    await press(TEAM_COPY.cancelInvite, [...container.querySelectorAll("[data-invite]")].at(-1)!);
    expect(note()).toBeNull();
  });

  it("a refused invitation leaves the last one's link to copy", async () => {
    await render(ok(view("owner")), sent(false), ok(withSent()), { status: 400, body: { error: "Bad.", code: "bad_address" } });
    await submit();
    await submit();
    expect(alerts()).toEqual(["Bad."]);
    expect(note()).toContain("tom@example.test");
  });

  it("does not clear what was typed while it was sending", async () => {
    await render(ok(view("owner")));
    await type(TEAM_COPY.email, "tom@example.test");
    let answer!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    await submit();
    await type(TEAM_COPY.email, "ana@exam");
    answers = [ok(withSent())];
    await act(async () => answer(new Response(JSON.stringify(sent(true).body), { status: 201 })));
    const id = [...container.querySelectorAll("label")].find((l) => l.textContent === TEAM_COPY.email)!.htmlFor;
    expect((document.getElementById(id) as HTMLInputElement).value).toBe("ana@exam");
  });

  it("a refusal because the page is out of date brings it up to date", async () => {
    const later = view("owner");
    later.teams[0].invites = [];
    await render(ok(view("owner")), { status: 404, body: { error: "Not found", code: "not_found" } }, ok(later));
    await press(TEAM_COPY.cancelInvite);
    expect(container.querySelectorAll("[data-invite]")).toHaveLength(0);
    expect(container.textContent).not.toContain("Not found");
  });

  it("a write the server took for another site's is a failure in our words, not the server's", async () => {
    await render(ok(view("owner")), { status: 403, body: { error: "Forbidden" } }, ok(view("owner")));
    await press(TEAM_COPY.cancelInvite);
    expect(alerts()).toEqual([TEAM_COPY.wentWrong]);
    expect(container.textContent).not.toContain("Forbidden");
  });

  it("says in our words that something is gone, when it is still on the page", async () => {
    await render(ok(view("owner")), { status: 404, body: { error: "Not found", code: "not_found" } }, ok(view("owner")));
    await press(TEAM_COPY.cancelInvite);
    expect(alerts()).toEqual([TEAM_COPY.gone]);
  });

  it("a write that went through is not called a failure when only the re-read failed", async () => {
    await render(ok(view("owner")), ok({ ok: true }), { status: 500, body: {} });
    await press(TEAM_COPY.remove, rows()[2]);
    await press(TEAM_COPY.remove, [...container.querySelectorAll("tr")].find((r) => r.textContent!.includes(TEAM_COPY.keep))!);
    expect(alerts()).toEqual([TEAM_COPY.outOfDate]);
    expect(buttons()).not.toContain(TEAM_COPY.keep);
  });

  it("an older answer that arrives last does not undo a newer one", async () => {
    await render(ok(view("owner")));
    const reads: ((v: unknown) => void)[] = [];
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method
        ? new Response("{}", { status: 200 })
        : new Promise<Response>((r) => reads.push((v) => r(new Response(JSON.stringify(v), { status: 200 }))))
    );
    const [first, second] = [...container.querySelectorAll("[data-invite]")];
    await press(TEAM_COPY.cancelInvite, first);
    await press(TEAM_COPY.cancelInvite, second);
    const one = view("owner");
    one.teams[0].invites = one.teams[0].invites!.slice(1);
    const none = view("owner");
    none.teams[0].invites = [];
    await act(async () => reads[1](none));
    await act(async () => reads[0](one));
    expect(container.querySelectorAll("[data-invite]")).toHaveLength(0);
  });

  it("a question asked again does not open with the last refusal", async () => {
    await render(ok(view("owner")), { status: 400, body: { error: "No.", code: "x" } });
    const question = () => [...container.querySelectorAll("tr")].find((r) => r.textContent!.includes(TEAM_COPY.keep))!;
    await press(TEAM_COPY.remove, rows()[2]);
    await press(TEAM_COPY.remove, question());
    expect(alerts()).toEqual(["No."]);
    await press(TEAM_COPY.keep);
    await press(TEAM_COPY.remove, rows()[2]);
    expect(alerts()).toEqual([]);
  });
});

describe("removing and leaving", () => {
  it("asks first, and does nothing when told to keep", async () => {
    await render(ok(view("owner")));
    await press(TEAM_COPY.remove, rows()[2]);
    expect(container.textContent).toContain(TEAM_COPY.removeAsk("member@example.test", "Acme"));
    await press(TEAM_COPY.keep);
    expect(container.textContent).not.toContain(TEAM_COPY.removeAsk("member@example.test", "Acme"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["owner", "admin"] as const)("says that the person loses their seat, when the %s asks", async (role) => {
    const seen = view(role);
    seen.teams[0].members = seen.teams[0].members.map((m) => ({ ...m, hasSeat: true }));
    await render(ok(seen));
    await press(TEAM_COPY.remove, rows()[2]);
    expect(container.textContent).toContain(TEAM_COPY.removeAskSeat("member@example.test", "Acme"));
    expect(container.textContent).toContain("lose their Pro seat.");
  });

  it("says that they lose their seat, when they leave", async () => {
    const seen = view("member");
    seen.teams[0].members = seen.teams[0].members.map((m) => (m.userId === "member" ? { ...m, hasSeat: true } : m));
    await render(ok(seen));
    await press(TEAM_COPY.leave);
    expect(container.textContent).toContain(TEAM_COPY.leaveAskSeat("Acme"));
  });

  it("leaving the last team takes the page and its menu item away", async () => {
    await render(ok(view("member")), ok({ ok: true }), { status: 404, body: { error: "Not found", code: "not_found" } });
    await press(TEAM_COPY.leave);
    expect(container.textContent).toContain(TEAM_COPY.leaveAsk("Acme"));
    // The row's own button is gone while it asks, so this is the answer.
    await press(TEAM_COPY.leave);
    expect(lastWrite().slice(0, 2)).toEqual(["DELETE", "/api/teams/t1/members/member"]);
    expect(h.patch).toHaveBeenCalledWith({ seesTeams: false });
    expect(h.replace).toHaveBeenCalledWith("/dashboard");
  });
});

describe("seats", () => {
  const S = TEAM_COPY.seats;
  const assign = vi.fn();
  /** jsdom cannot leave a page, so what would is watched instead. */
  function at(search = "") {
    vi.stubGlobal("location", { ...window.location, search, assign });
  }
  beforeEach(() => at());
  const seated = (role: "owner" | "admin", seats: object, over: object = {}) => {
    const page = view(role);
    Object.assign(page.teams[0], { seats, ...(role === "owner" ? { mayBuySeats: true } : {}), ...over });
    return page;
  };
  const billing = (over: object = {}) => ({ pastDue: false, renewsAt: "2027-02-01T12:00:00.000Z", endsAt: null, ...over });
  const offered = () => {
    const page = view("owner");
    Object.assign(page.teams[0], { mayBuySeats: true });
    return page;
  };
  const text = () => container.textContent!;

  it("says nothing about them to an owner who cannot buy any", async () => {
    await render(ok(view("owner")));
    expect(text()).not.toContain(S.title);
  });

  it("buys for everybody on the team, and goes to Stripe to pay", async () => {
    await render(ok(offered()), ok({ url: "https://checkout.stripe.com/c/1" }), ok(offered()));
    expect(text()).toContain(S.atLeast(4));
    await type(S.billed, "yearly");
    await submit();
    expect(lastWrite()).toEqual(["POST", "/api/teams/t1/seats", { seats: 4, interval: "yearly" }]);
    expect(assign).toHaveBeenCalledWith("https://checkout.stripe.com/c/1");
  });

  it("goes to no address but Stripe's", async () => {
    await render(ok(offered()), ok({ url: "https://stripe.com.example.test/" }), ok(offered()));
    await submit();
    expect(assign).not.toHaveBeenCalled();
  });

  it("back from paying, says so in place of the form, and looks until they are there", async () => {
    vi.useFakeTimers();
    at("?seats=t1");
    await render(ok(offered()), ok(seated("owner", { paid: 4, open: 0, without: 0, billing: billing() })));
    expect(text()).toContain(S.bought);
    expect(buttons()).not.toContain(S.buy);
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    expect(text()).toContain("4 seats, 0 open.");
    vi.useRealTimers();
  });

  it("back from paying for one team, says nothing of it on another", async () => {
      at("?seats=another");
      await render(ok(offered()));
      expect(text()).not.toContain(S.bought);
      expect(buttons()).toContain(S.buy);
  });

  it("an admin sees how many, and who has one, and can change nothing", async () => {
    const page = seated("admin", { paid: 1, open: 0, without: 3 });
    Object.assign(page.teams[0].members[0], { hasSeat: true });
    await render(ok(page));
    expect(text()).toContain("1 seat, 0 open.");
    expect(rows().map((r) => r.textContent!.includes(TEAM_COPY.noSeat))).toEqual([false, true, true, true]);
    for (const label of [S.add, S.remove, S.portal]) expect(buttons()).not.toContain(label);
    expect(text()).not.toContain("Renews");
  });

  it("adds some: the amount first, then the same amount is paid", async () => {
    const page = seated("owner", { paid: 2, open: 0, without: 2, billing: billing() });
    await render(
      ok(page),
      ok({ dueNow: 1234, each: 2000, currency: "usd", interval: "monthly", at: 77 }),
      ok(page),
      { status: 402, body: { error: "Declined.", code: "declined" } },
      ok(page)
    );
    expect(text()).toContain(S.without(2));
    expect(buttons()).not.toContain(S.remove);
    await press(S.add);
    await type(S.howMany, "2");
    await submit();
    expect(lastWrite()).toEqual(["POST", "/api/teams/t1/seats/preview", { from: 2, to: 4 }]);
    expect(text()).toContain("Add 2 seats? You'll be charged $12.34 now for the rest of this period. After that, 4 seats are $20.00 a month.");
    await press(S.addYes);
    expect(lastWrite()).toEqual(["PATCH", "/api/teams/t1/seats", { from: 2, to: 4, at: 77 }]);
    expect(text()).toContain("Declined.");
  });

  it("takes open ones away once it has asked", async () => {
    const page = seated("owner", { paid: 6, open: 2, without: 0, billing: billing() });
    await render(ok(page));
    await press(S.remove);
    await submit();
    expect(text()).toContain("Remove 1 open seat? The unused time comes off your next invoice. It isn't refunded to your card.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await press(S.removeYes);
    expect(lastWrite()).toEqual(["PATCH", "/api/teams/t1/seats", { from: 6, to: 5 }]);
  });

  it("says when a payment failed, and when they end", async () => {
    await render(ok(seated("owner", { paid: 4, open: 0, without: 0, billing: billing({ pastDue: true, endsAt: "2027-03-01T12:00:00.000Z" }) })));
    expect(text()).toContain(S.pastDue);
    expect(text()).toContain("Your seats end on Mar 1, 2027.");
    expect(text()).not.toContain("Renews");
    expect(buttons()).not.toContain(S.add);
    expect(buttons()).toContain(S.portal);
  });

  it("tells a member where their plan comes from", async () => {
    const page = view("member");
    Object.assign(page.teams[0].members[2], { hasSeat: true });
    await render(ok(page));
    expect(text()).toContain(TEAM_COPY.memberSeat);
    expect(text()).not.toContain(TEAM_COPY.noSeat);
  });

  it("survives a translated page", async () => {
    const page = seated("owner", { paid: 6, open: 2, without: 1, billing: billing() });
    await render(ok(page));
    translatePage(container);
    await press(S.remove);
    translatePage(container);
    await submit();
    translatePage(container);
    await press(S.no);
    expect(buttons().some((b) => b!.includes(S.portal))).toBe(true);
  });
});

it("nothing on the page is captured, and a translated page survives its states", async () => {
  await render(ok(view("owner")), { status: 409, body: { error: "No.", code: "owner_only" } });
  expect(container.firstElementChild!.classList.contains("ph-no-capture")).toBe(true);
  expect(translatePage(container)).toBeGreaterThan(20);
  await press(TEAM_COPY.remove, rows()[2]);
  translatePage(container);
  await press(TEAM_COPY.remove, [...container.querySelectorAll("tr")].find((r) => r.textContent!.includes(TEAM_COPY.keep))!);
  translatePage(container);
  await press(TEAM_COPY.keep);
  expect(rows()).toHaveLength(4);
});
