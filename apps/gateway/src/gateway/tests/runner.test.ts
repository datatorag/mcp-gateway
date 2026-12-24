/**
 * The case runner (SCRUM-303).
 *
 * The assertions that matter here are about what happens when a case goes
 * WRONG: cleanup after a throw, cleanup after a timeout, a failing undo not
 * stopping the next. A suite tested only on its happy path is a suite whose
 * cleanup nobody has ever seen run.
 */

import { describe, expect, it, vi } from "vitest";
import {
  CaseTimeout,
  createUntil,
  isTransient,
  orderByNeeds,
  runOneCase,
  type Clock,
  type ContextParts,
} from "./runner";
import type { CaseContext, TestCase } from "./types";

const parts = (): ContextParts => ({
  call: vi.fn().mockResolvedValue({ content: [] }),
  rpc: vi.fn().mockResolvedValue({}),
  http: vi.fn().mockResolvedValue(new Response("ok")),
  fixture: vi.fn().mockReturnValue("fixture-id"),
  address: vi.fn().mockReturnValue("role@example.test"),
  trashOwnMessage: vi.fn().mockResolvedValue("trashed"),
  from: vi.fn().mockReturnValue({}),
  share: vi.fn(),
  gateway: {
    registrySurface: vi.fn().mockResolvedValue({ plugins: [] }),
    classify: vi.fn().mockReturnValue({}),
    nonAdminView: vi.fn().mockResolvedValue({
      listed: 0,
      visibleAdminTools: [],
      normalisedRefusals: {},
      unregisteredName: "zz",
    }),
  },
});

const testCase = (over: Partial<TestCase> & { id: string }): TestCase => ({
  title: over.id,
  covers: [],
  accounts: [],
  run: async () => {},
  ...over,
});

const run = (c: TestCase, over: Partial<ContextParts> = {}, graceMs = 30) =>
  runOneCase(c, { runId: "run-0123456789", makeParts: () => ({ ...parts(), ...over }), graceMs });

describe("a case that passes", () => {
  it("is a pass with nothing to clean", async () => {
    const out = await run(testCase({ id: "C1" }));
    expect(out).toMatchObject({ caseId: "C1", status: "pass", cleanup: "none_needed" });
  });

  it("gets a stamp that carries the run and the case", async () => {
    let seen = "";
    await run(testCase({ id: "D1", run: async (ctx) => { seen = ctx.stamp; } }));
    expect(seen).toContain("D1");
    expect(seen).toContain("run-0123");
  });
});

describe("cleanup", () => {
  it("runs undos in REVERSE, which is the only order that works when one artifact is inside another", async () => {
    const order: string[] = [];
    const out = await run(
      testCase({
        id: "D2",
        run: async (ctx) => {
          ctx.defer("folder", async () => { order.push("folder"); });
          ctx.defer("file in it", async () => { order.push("file"); });
        },
      })
    );
    expect(order).toEqual(["file", "folder"]);
    expect(out.cleanup).toBe("clean");
  });

  it("runs after the body THREW, which is the case whose mess nobody watches", async () => {
    const undone: string[] = [];
    const out = await run(
      testCase({
        id: "D3",
        run: async (ctx) => {
          ctx.defer("draft", async () => { undone.push("draft"); });
          throw new Error("expected 2 rows, got 0");
        },
      })
    );
    expect(out.status).toBe("fail");
    expect(undone).toEqual(["draft"]);
    expect(out.cleanup).toBe("clean");
    expect(out.evidence.join(" ")).toContain("expected 2 rows");
  });

  it("one failing undo does not stop the next, and the case is marked leaked", async () => {
    const undone: string[] = [];
    const out = await run(
      testCase({
        id: "D4",
        run: async (ctx) => {
          ctx.defer("first", async () => { undone.push("first"); });
          ctx.defer("second", async () => { throw new Error("404 from the API"); });
        },
      })
    );
    expect(undone).toEqual(["first"]);
    expect(out.cleanup).toBe("leaked");
    expect(out.evidence.join(" ")).toContain("cleanup failed for second");
  });

  it("a leaked cleanup does not turn a passing assertion into a failure", async () => {
    // They are separate columns on purpose: a reader needs both facts.
    const out = await run(
      testCase({ id: "D5", run: async (ctx) => { ctx.defer("x", async () => { throw new Error("no"); }); } })
    );
    expect(out.status).toBe("pass");
    expect(out.cleanup).toBe("leaked");
  });
});

describe("timeouts", () => {
  it("a case that never returns is a failure with its evidence, not a hang", async () => {
    const out = await run(
      testCase({
        id: "D6",
        timeoutMs: 20,
        run: async (ctx) => {
          ctx.evidence("started the upload");
          await new Promise(() => {});
        },
      })
    );
    expect(out.status).toBe("fail");
    expect(out.evidence[0]).toBe("started the upload");
    expect(out.evidence.join(" ")).toContain("exceeded 20 ms");
  });

  it("still runs the undos registered before it hung", async () => {
    const undone: string[] = [];
    const out = await run(
      testCase({
        id: "D7",
        timeoutMs: 20,
        run: async (ctx) => {
          ctx.defer("upload", async () => { undone.push("upload"); });
          await new Promise(() => {});
        },
      })
    );
    expect(undone).toEqual(["upload"]);
    expect(out.status).toBe("fail");
  });
});

/** A case past its deadline. Its body cannot be killed, so what is pinned is
 * that it can do nothing more, that what it was doing is still cleaned up,
 * and that the result says so when it might not have been. */
describe("a body that outlives its deadline", () => {
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const OK = { content: [{ type: "text", text: "ok" }] };
  const runWith = (c: TestCase, over: Partial<ContextParts>, graceMs = 200) => run(c, over, graceMs);

  it("makes no further call, of any kind", async () => {
    const reached: string[] = [];
    const refused: string[] = [];
    const reach = (name: string, answer: unknown) => async () => { reached.push(name); return answer as never; };
    const out = await runWith(
      testCase({
        id: "T1",
        timeoutMs: 20,
        run: async (ctx) => {
          await wait(60);
          const attempts: Record<string, () => Promise<unknown>> = {
            call: () => ctx.call("gws-mcp__gmail_send", {}),
            rpc: () => ctx.rpc("tools/list"),
            http: () => ctx.http("/health"),
            trash: () => ctx.trashOwnMessage("m1"),
            until: () => ctx.until("anything", async () => { reached.push("until"); return 1; }),
          };
          for (const [name, attempt] of Object.entries(attempts)) await attempt().catch(() => refused.push(name));
        },
      }),
      {
        call: reach("call", OK),
        rpc: reach("rpc", {}),
        http: reach("http", new Response("")),
        trashOwnMessage: reach("trash", "trashed"),
      }
    );
    expect(refused).toEqual(["call", "rpc", "http", "trash", "until"]);
    expect(reached).toEqual([]);
    expect(out.status).toBe("fail");
    expect(out.evidence.join(" ")).toContain("exceeded 20 ms");
  });

  it("is not run again, whatever its limit reads like", async () => {
    let attempts = 0;
    const out = await runWith(testCase({ id: "T2", timeoutMs: 503, run: async () => { attempts += 1; await wait(600); } }), {});
    expect(attempts).toBe(1);
    expect(out.status).toBe("fail");
  });

  it("still lets its undos call, through the same context", async () => {
    const calls: string[] = [];
    const out = await runWith(
      testCase({
        id: "T3",
        timeoutMs: 20,
        run: async (ctx) => {
          ctx.defer("doc", async () => { await ctx.call("gws-mcp__docs_delete", {}); });
          await wait(60);
          await ctx.call("gws-mcp__docs_create", {});
        },
      }),
      { call: async (tool) => { calls.push(tool); return OK; } }
    );
    expect(calls).toEqual(["gws-mcp__docs_delete"]);
    expect(out.cleanup).toBe("clean");
  });

  it("undoes what a call in flight at the deadline made, once that call answers", async () => {
    const calls: string[] = [];
    const out = await runWith(
      testCase({
        id: "T4",
        timeoutMs: 20,
        run: async (ctx) => {
          await ctx.call("gws-mcp__docs_create", {});
          ctx.defer("doc", async () => { await ctx.call("gws-mcp__docs_delete", {}); });
          await ctx.call("gws-mcp__docs_write", {});
        },
      }),
      { call: async (tool) => { calls.push(tool); if (tool.endsWith("create")) await wait(60); return OK; } }
    );
    expect(calls).toEqual(["gws-mcp__docs_create", "gws-mcp__docs_delete"]);
    expect(out).toMatchObject({ status: "fail", cleanup: "clean" });
  });

  it("says leaked when it had to be abandoned, and still runs the undos it had", async () => {
    const undone: string[] = [];
    let late: unknown;
    let finished!: () => void;
    const done = new Promise<void>((resolve) => { finished = resolve; });
    const out = await runWith(
      testCase({
        id: "T5",
        timeoutMs: 20,
        run: async (ctx) => {
          ctx.defer("first", async () => { undone.push("first"); });
          await wait(150);
          // The undos have run by now, so this one never would.
          try { ctx.defer("late", async () => { undone.push("late"); }); } catch (err) { late = err; }
          ctx.evidence("written after the result");
          finished();
        },
      }),
      {},
      30
    );
    expect(out).toMatchObject({ status: "fail", cleanup: "leaked" });
    expect(undone).toEqual(["first"]);
    expect(out.evidence.join(" ")).toContain("still running");
    await done;
    expect(late).toBeInstanceOf(Error);
    expect(undone).toEqual(["first"]);
    expect(out.evidence).not.toContain("written after the result");
  });

  it("stops waiting inside until, rather than at its next poll", async () => {
    let probes = 0;
    const started = Date.now();
    const out = await runWith(
      testCase({
        id: "T6",
        timeoutMs: 20,
        run: async (ctx) => { await ctx.until("mail", async () => { probes += 1; return undefined; }, { everyMs: 3_000 }); },
      }),
      {},
      1_000
    );
    expect(probes).toBe(1);
    expect(Date.now() - started).toBeLessThan(900);
    expect(out.cleanup).toBe("none_needed");
  });
});

describe("the one retry", () => {
  it("retries a transport failure once and passes if the second attempt works", async () => {
    let attempts = 0;
    const out = await run(
      testCase({
        id: "C2",
        run: async (ctx) => {
          attempts += 1;
          await ctx.call("gws-mcp__gmail_search", {});
        },
      }),
      {
        call: vi.fn()
          .mockRejectedValueOnce(new Error("fetch failed: ECONNRESET"))
          .mockResolvedValue({ content: [{ type: "text", text: "ok" }] }),
      }
    );
    expect(attempts).toBe(2);
    expect(out.status).toBe("pass");
    expect(out.evidence.join(" ")).toContain("retried once");
  });

  /* The gateway answers a thrown transport failure with the generic sentence
   * and the failure marker in `_meta`, so the words no longer say "fetch
   * failed": the marker on the case's last answer is what says it. */
  const GENERIC = "Something went wrong while processing your request.";
  const answering = (result: unknown) => () => ({ ...parts(), call: vi.fn().mockResolvedValue(result) });
  const failingCase = (id: string, counter: { attempts: number }, tool = "atlassian-mcp__jira_get_issue") =>
    testCase({
      id,
      run: async (ctx) => {
        counter.attempts += 1;
        const result = await ctx.call(tool, { issue_key: "FIX-1" });
        if (result.isError && counter.attempts === 1) {
          throw new Error(`the issue read failed: ${result.content.map((c) => c.text ?? "").join(" ")}`);
        }
      },
    });

  it("retries once when the last answer carries the unreachable or transient marker", async () => {
    for (const kind of ["unreachable", "transient"]) {
      const counter = { attempts: 0 };
      const out = await runOneCase(failingCase(`C2-${kind}`, counter), {
        runId: "run-0123456789",
        makeParts: answering({
          content: [{ type: "text", text: GENERIC }],
          isError: true,
          _meta: { "datatorag.com/error": { kind } },
        }),
      });
      expect(counter.attempts, kind).toBe(2);
      expect(out.status, kind).toBe("pass");
      expect(out.evidence.join(" "), kind).toContain("retried once");
    }
  });

  it("never reruns a write whose answer is marked: the write may have landed", async () => {
    const counter = { attempts: 0 };
    const out = await runOneCase(failingCase("C2-write", counter, "atlassian-mcp__jira_create_issue"), {
      runId: "run-0123456789",
      makeParts: answering({
        content: [{ type: "text", text: GENERIC }],
        isError: true,
        _meta: { "datatorag.com/error": { kind: "unreachable" } },
      }),
    });
    expect(counter.attempts).toBe(1);
    expect(out.status).toBe("fail");
  });

  it("does not retry the generic sentence with no transport marker", async () => {
    const counter = { attempts: 0 };
    const out = await runOneCase(failingCase("C2-db", counter), {
      runId: "run-0123456789",
      makeParts: answering({ content: [{ type: "text", text: GENERIC }], isError: true }),
    });
    expect(counter.attempts).toBe(1);
    expect(out.status).toBe("fail");
  });

  it.each([
    ["unreachable", { kind: "unreachable" }, true],
    ["transient", { kind: "transient" }, true],
    ["an http 404", { kind: "http", status: 404 }, false],
    ["no marker", undefined, false],
  ])("reads a read's last answer marked %s", (_label, failure, transient) => {
    const result = { content: [], isError: true, ...(failure ? { _meta: { "datatorag.com/error": failure } } : {}) };
    expect(isTransient(new Error(`the read failed: ${GENERIC}`), { wrote: false, lastResult: result })).toBe(transient);
  });

  it("counts a tool nobody classified as a write", async () => {
    const counter = { attempts: 0 };
    await runOneCase(failingCase("C2-unclassified", counter, "some-mcp__never_classified"), {
      runId: "run-0123456789",
      makeParts: answering({
        content: [{ type: "text", text: GENERIC }],
        isError: true,
        _meta: { "datatorag.com/error": { kind: "unreachable" } },
      }),
    });
    expect(counter.attempts).toBe(1);
  });

  it("still never retries an assertion, whatever the last answer carried", () => {
    const result = { content: [], isError: true, _meta: { "datatorag.com/error": { kind: "unreachable" } } };
    expect(isTransient(new Error("expected 3, got 2"), { wrote: false, lastResult: result })).toBe(false);
  });

  it.each([
    ["the write's own transport failed", ["gws-mcp__gmail_send"], new Error("fetch failed: ECONNRESET")],
    ["a read after a write failed", ["gws-mcp__gmail_send", "gws-mcp__gmail_search"], new Error("socket hang up")],
  ])("never reruns a case that wrote: %s", async (_label, tools, failure) => {
    const calls: string[] = [];
    const out = await run(
      testCase({ id: "C2-wrote", run: async (ctx) => { for (const tool of tools) await ctx.call(tool, {}); } }),
      {
        call: vi.fn(async (tool: string) => {
          calls.push(tool);
          if (calls.length === tools.length) throw failure;
          return { content: [{ type: "text", text: "ok" }] };
        }),
      }
    );
    expect(calls).toEqual(tools);
    expect(out.status).toBe("fail");
  });

  it("never reruns a case that posted over http or trashed a message", async () => {
    for (const write of [
      (ctx: CaseContext) => ctx.http("/files/u/x", { method: "PUT" }),
      (ctx: CaseContext) => ctx.trashOwnMessage("m1"),
    ]) {
      let attempts = 0;
      await run(
        testCase({
          id: "C2-other-writes",
          run: async (ctx) => { attempts += 1; await write(ctx); await ctx.call("gws-mcp__gmail_search", {}); },
        }),
        {
          http: vi.fn().mockResolvedValue(new Response("")),
          trashOwnMessage: vi.fn().mockResolvedValue("trashed"),
          call: vi.fn().mockRejectedValue(new Error("fetch failed")),
        }
      );
      expect(attempts).toBe(1);
    }
  });

  it.each(["upstream returned 503", "rate limit exceeded", "temporarily unavailable", "row 512 is missing"])(
    "does not take a tool's words, or a case's, for a transport failure: %s",
    async (words) => {
      let attempts = 0;
      const out = await run(
        testCase({
          id: "C2-words",
          run: async (ctx) => {
            attempts += 1;
            const result = await ctx.call("gws-mcp__gmail_search", {});
            throw new Error(`the search answered with an error: ${result.content[0]!.text}`);
          },
        }),
        { call: vi.fn().mockResolvedValue({ content: [{ type: "text", text: words }], isError: true }) }
      );
      expect(attempts).toBe(1);
      expect(out.status).toBe("fail");
    }
  );

  it("NEVER retries an assertion failure", async () => {
    // Retrying an assertion until it passes is how a suite stops meaning
    // anything, so this is the load-bearing negative.
    let attempts = 0;
    const out = await run(
      testCase({
        id: "C3",
        run: async () => {
          attempts += 1;
          throw new Error("expected 3 ranges, got 2");
        },
      })
    );
    expect(attempts).toBe(1);
    expect(out.status).toBe("fail");
  });

  it.each([
    ["a send refusal", "send refused: cc holds an address", false],
    ["an assertion", "expected 3, got 2", false],
    ["a reset socket", "socket hang up", true],
    ["a 503", "upstream returned 503", true],
    ["a rate limit", "rate limit exceeded", true],
  ])("classifies %s thrown by a call, and never one after a write or in a case's own words", (_label, message, transient) => {
    const err = new Error(message);
    expect(isTransient(err, { wrote: false, transportError: err })).toBe(transient);
    expect(isTransient(err, { wrote: true, transportError: err })).toBe(false);
    expect(isTransient(err, { wrote: false })).toBe(false);
  });
});

describe("until", () => {
  const fakeClock = (): Clock => {
    let t = 0;
    return { now: () => t, sleep: async (ms) => { t += ms; } };
  };

  it("returns as soon as the probe answers", async () => {
    const until = createUntil(fakeClock());
    const probe = vi.fn().mockResolvedValue("found");
    expect(await until("the message", probe)).toBe("found");
    expect(probe).toHaveBeenCalledOnce();
  });

  it("polls until it answers, rather than sleeping a guessed amount", async () => {
    const until = createUntil(fakeClock());
    let n = 0;
    const value = await until("the message", async () => (++n === 3 ? "found" : undefined), { everyMs: 10 });
    expect(value).toBe("found");
    expect(n).toBe(3);
  });

  it("gives up at the budget and says what it waited for", async () => {
    const until = createUntil(fakeClock());
    await expect(
      until("the message to arrive", async () => undefined, { everyMs: 10, forMs: 50 })
    ).rejects.toThrow(/the message to arrive/);
  });
});

describe("orderByNeeds", () => {
  it("puts a dependency before the case that needs it", () => {
    const { order } = orderByNeeds([
      testCase({ id: "D11", needs: ["D10"] }),
      testCase({ id: "D10" }),
    ]);
    expect(order.map((c) => c.id)).toEqual(["D10", "D11"]);
  });

  it("names a case whose dependency is not in this run, instead of running it", () => {
    const { order, unresolved } = orderByNeeds([testCase({ id: "D11", needs: ["D10"] })]);
    expect(order).toHaveLength(0);
    expect(unresolved[0]).toMatchObject({ caseId: "D11" });
    expect(unresolved[0].reason).toContain("D10");
  });

  it("reports a cycle rather than picking an order", () => {
    const { order, unresolved } = orderByNeeds([
      testCase({ id: "A", needs: ["B"] }),
      testCase({ id: "B", needs: ["A"] }),
    ]);
    expect(order).toHaveLength(0);
    expect(unresolved.map((u) => u.reason)).toEqual(["its needs form a cycle", "its needs form a cycle"]);
  });

  it("keeps a long chain in order", () => {
    const { order } = orderByNeeds([
      testCase({ id: "D13", needs: ["D12"] }),
      testCase({ id: "D12", needs: ["D11"] }),
      testCase({ id: "D11", needs: ["D10"] }),
      testCase({ id: "D10" }),
    ]);
    expect(order.map((c) => c.id)).toEqual(["D10", "D11", "D12", "D13"]);
  });
});

describe("CaseTimeout", () => {
  it("is an Error subclass, so it survives a catch that checks instanceof", () => {
    expect(new CaseTimeout("x")).toBeInstanceOf(Error);
  });
});
