import { describe, expect, it } from "vitest";
import { runEmail } from "./notify";

/* SCRUM-225: the one email a scheduled run may send. Outbound copy, so the
 * house rules are assertions: no em-dashes, a lowercase subject, one link per
 * path, and nothing a user did not already see in their own thread. */

const base = {
  skillTitle: "Get a morning brief across your mail, calendar and tasks with Claude",
  threadUrl: "https://example.com/dashboard/agent?thread=t-1",
  connectionsUrl: "https://example.com/dashboard/connections",
  billingUrl: "https://example.com/dashboard/billing",
  skillsUrl: "https://example.com/dashboard/skills",
  service: null as string | null,
  access: null as string | null,
  account: null as string | null,
  gaps: [] as Array<{ service: string; access: string | null; account: string | null }>,
  error: null as string | null,
  resultText: "Three things need you today. Two invites unanswered.",
};

const ALL = ["succeeded", "refused", "reconnect", "missing_scope", "failed"] as const;

describe("runEmail", () => {
  it("has no em or en dashes and a lowercase subject in every outcome", () => {
    const missingScope = { ...base, status: "missing_scope" as const, service: "google-workspace" };
    for (const input of [
      ...ALL.map((status) => ({ ...base, status })),
      missingScope,
      { ...missingScope, access: "Gmail" },
    ]) {
      const email = runEmail(input);
      expect(email.subject + email.text + email.html).not.toContain("\u2013");
      expect(email.html).not.toContain("&ndash;");
      expect(email.subject).toBe(email.subject.toLowerCase());
      expect(email.subject + email.text + email.html).not.toContain("\u2014");
      expect(email.html).not.toContain("&mdash;");
    }
  });

  it("succeeded: the outcome, the result, and the thread link", () => {
    const email = runEmail({ ...base, status: "succeeded" });
    expect(email.subject).toContain("ran");
    expect(email.text).toContain("Three things need you today.");
    expect(email.text).toContain(base.threadUrl);
    expect(email.text).not.toContain(base.billingUrl);
  });

  it("refused: says the allowance is reached, what resets, and where to upgrade", () => {
    const email = runEmail({ ...base, status: "refused" });
    expect(email.subject).toContain("paused");
    expect(email.text).toContain("run allowance");
    expect(email.text).toContain(base.billingUrl);
    expect(email.text).toContain(base.skillsUrl);
  });

  it("reconnect: names the service and links the connect page, then the schedule to resume", () => {
    const email = runEmail({ ...base, status: "reconnect", service: "google-workspace" });
    expect(email.text).toContain("Google Workspace");
    expect(email.text).toContain(base.connectionsUrl);
    expect(email.text).toContain(base.skillsUrl);
  });

  it("reconnect: today's words, unchanged", () => {
    {
      const email = runEmail({ ...base, status: "reconnect", service: "google-workspace" });
      expect(email.subject).toBe("your schedule needs a reconnect: get a morning brief across your mail, calendar and tasks");
      expect(email.text).toBe(
        [
          'Your scheduled skill "Get a morning brief across your mail, calendar and tasks" stopped because Google Workspace is no longer connected, so the schedule is paused until you reconnect it.',
          "",
          `Reconnect here: ${base.connectionsUrl}`,
          `Then resume the schedule here: ${base.skillsUrl}`,
          `What it managed before stopping is in the thread: ${base.threadUrl}`,
          "",
          "Cheers,",
          "DataToRAG",
        ].join("\n")
      );
    }
  });

  it("missing scope: names the access to grant and links the service's own page, never 'reconnect'", () => {
    const email = runEmail({ ...base, status: "missing_scope", service: "google-workspace", access: "Gmail" });
    expect(email.subject).toBe("your schedule needs more access: get a morning brief across your mail, calendar and tasks");
    expect(email.text).toBe(
      [
        'Your scheduled skill "Get a morning brief across your mail, calendar and tasks" stopped because your Google Workspace connection does not include access to Gmail, so the schedule is paused until you grant it.',
        "",
        "Grant it here: https://example.com/dashboard/connections/google-workspace",
        `Then resume the schedule here: ${base.skillsUrl}`,
        `What it managed before stopping is in the thread: ${base.threadUrl}`,
        "",
        "Cheers,",
        "DataToRAG",
      ].join("\n")
    );
    expect(email.text.toLowerCase()).not.toContain("reconnect");
    // Our own link, so it is an anchor.
    expect(email.html).toContain('<a href="https://example.com/dashboard/connections/google-workspace">');
  });

  it("missing scope with the account known: names it, in the same sentence", () => {
    const email = runEmail({
      ...base,
      status: "missing_scope",
      service: "google-workspace",
      access: "Gmail",
      account: "a@example.com",
    });
    expect(email.text.split("\n")[0]).toBe(
      'Your scheduled skill "Get a morning brief across your mail, calendar and tasks" stopped because your Google Workspace connection a@example.com does not include access to Gmail, so the schedule is paused until you grant it.'
    );
  });

  it("a missing-scope pause with a covered gap: the summary line after the grant link, in text and html", () => {
    const email = runEmail({
      ...base,
      status: "missing_scope",
      service: "google-workspace",
      access: "Drive",
      account: "a@example.com",
      gaps: [{ service: "google-workspace", access: "Gmail", account: "<i>a</i>@example.com" }],
    });
    const lines = email.text.split("\n");
    const grant = lines.indexOf("Grant it here: https://example.com/dashboard/connections/google-workspace");
    expect(grant).toBe(2);
    expect(lines[grant + 1]).toBe(
      "The run finished, but your Google Workspace account <i>a</i>@example.com does not include access to Gmail. Grant it here: https://example.com/dashboard/connections/google-workspace"
    );
    expect(lines[grant + 2]).toBe(`Then resume the schedule here: ${base.skillsUrl}`);
    const html = email.html;
    const grantAt = html.indexOf("Grant it here:");
    const gapAt = html.indexOf("The run finished, but your Google Workspace account &lt;i&gt;a&lt;/i&gt;@example.com");
    expect(grantAt).toBeGreaterThan(-1);
    expect(gapAt).toBeGreaterThan(grantAt);
    expect(gapAt).toBeLessThan(html.indexOf("Then resume the schedule here:"));
    expect(html).not.toContain("<i>a</i>");
  });

  it("escapes the account in the pause email's html part", () => {
    const email = runEmail({
      ...base,
      status: "missing_scope",
      service: "google-workspace",
      access: "Gmail",
      account: "<i>a</i>@example.com",
    });
    expect(email.html).not.toContain("<i>a</i>");
    expect(email.html).toContain("&lt;i&gt;a&lt;/i&gt;@example.com");
  });

  it("missing scope with no access named: says a permission is missing, still never 'reconnect'", () => {
    const email = runEmail({ ...base, status: "missing_scope", service: "google-workspace" });
    expect(email.text.split("\n")[0]).toBe(
      'Your scheduled skill "Get a morning brief across your mail, calendar and tasks" stopped because your Google Workspace connection is missing a permission the skill needs, so the schedule is paused until you grant it.'
    );
    expect(email.text).toContain("Grant it here: https://example.com/dashboard/connections/google-workspace");
  });

  it("succeeded with a covered missing scope: one line naming the account and the access, with the grant link", () => {
    const email = runEmail({
      ...base,
      status: "succeeded",
      gaps: [{ service: "google-workspace", access: "Gmail", account: "a@example.com" }],
    });
    expect(email.text.split("\n")).toEqual([
      'Your scheduled skill "Get a morning brief across your mail, calendar and tasks" just ran. Here is how it ended:',
      "",
      "Three things need you today. Two invites unanswered.",
      "",
      "The run finished, but your Google Workspace account a@example.com does not include access to Gmail. Grant it here: https://example.com/dashboard/connections/google-workspace",
      `The full thread, with every step it took: ${base.threadUrl}`,
      "",
      "Cheers,",
      "DataToRAG",
    ]);
    expect(email.html).toContain('<a href="https://example.com/dashboard/connections/google-workspace">');
  });

  it("the gap line without a known account or access says so plainly", () => {
    const email = runEmail({ ...base, status: "succeeded", gaps: [{ service: "google-workspace", access: null, account: null }] });
    expect(email.text).toContain(
      "The run finished, but one of your Google Workspace accounts is missing a permission the skill needs. Grant it here: https://example.com/dashboard/connections/google-workspace"
    );
  });

  it("escapes the account in the html part", () => {
    const email = runEmail({
      ...base,
      status: "succeeded",
      gaps: [{ service: "google-workspace", access: "Gmail", account: "<b>x</b>@example.com" }],
    });
    expect(email.html).not.toContain("<b>x</b>");
    expect(email.html).toContain("&lt;b&gt;x&lt;/b&gt;@example.com");
  });

  it("a succeeded run with no gap is word for word what it was", () => {
    const email = runEmail({ ...base, status: "succeeded" });
    expect(email.text).not.toContain("The run finished, but");
  });

  it("failed: says it did not finish, carries the capped reason, links the thread", () => {
    const email = runEmail({ ...base, status: "failed", error: "provider unavailable" });
    expect(email.subject).toContain("did not finish");
    expect(email.text).toContain("provider unavailable");
    expect(email.text).toContain(base.threadUrl);
  });

  it("escapes user-visible text in the html part", () => {
    const email = runEmail({ ...base, status: "succeeded", resultText: "<script>alert(1)</script> & done" });
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("&lt;script&gt;");
    expect(email.html).toContain("&amp; done");
  });

  it("caps the result excerpt so a long brief does not become the email", () => {
    const email = runEmail({ ...base, status: "succeeded", resultText: "x".repeat(5000) });
    expect(email.text.length).toBeLessThan(2500);
  });

  it("anchors only our own links; a URL the model repeated from a tool result stays plain text", () => {
    const email = runEmail({ ...base, status: "succeeded", resultText: "See https://example.org/click-me for details." });
    expect(email.html).toContain(`<a href="${base.threadUrl}">`);
    expect(email.html).not.toContain('href="https://example.org/click-me"');
    expect(email.html).toContain("https://example.org/click-me");
  });
});
