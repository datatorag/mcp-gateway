import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FREE_MONTHLY_AGENT_RUNS,
  FREE_MONTHLY_CAP,
  PRO_MONTHLY_INCLUDED,
  planLimits,
} from "@/gateway/billing/plans";
import { PRO_RUNS_BULLET, freeAllowanceBullet, proAllowanceBullet } from "./allowances";

/**
 * Accuracy pins for the published pricing copy. Each rule here is
 * one we have been burned by, and each is mechanical — a fixed token that is
 * present or absent — which is the only kind of claim a test can hold; the
 * judgment calls (what a tier may promise) stay in review.
 */

const read = (...segments: string[]) =>
  readFileSync(join(process.cwd(), ...segments), "utf8");

const page = read("src", "app", "pricing", "page.tsx");
const ctas = read("src", "app", "pricing", "pricing-ctas.tsx");
const allowances = read("src", "app", "pricing", "allowances.ts");
// The tier cards moved here in SCRUM-352, shared with the Billing page, so
// every rule about what a tier says reads this file.
const cards = read("src", "components", "plan-cards.tsx");
const comparisonPost = read(
  "content",
  "blog",
  "composio-vs-pipedream.md"
);

describe("pricing page copy", () => {
  it("contains no trial language — the concept was deleted, not reworded", () => {
    // There is no trial in the product: no trial plan, no trial column, no
    // time-boxed anything. The free tier is the trial. Copy resurrecting the
    // word would describe a product state that cannot occur.
    expect(page).not.toMatch(/trial/i);
    expect(ctas).not.toMatch(/trial/i);
    expect(cards).not.toMatch(/trial/i);
  });

  it("does not name the third tier 'Scale' — it is Enterprise", () => {
    expect(page).not.toMatch(/\bScale\b/);
    expect(cards).not.toMatch(/\bScale\b/);
  });

  it("does not publish an overage rate — metered overage is not built", () => {
    // A published per-call rate we cannot bill is a claim, not a price.
    expect(page).not.toMatch(/\$0\.0|per[ -]call|overage/i);
    expect(ctas).not.toMatch(/\$0\.0|per[ -]call|overage/i);
    expect(cards).not.toMatch(/\$0\.0|per[ -]call|overage/i);
  });

  it("renders call allowances from billing/plans.ts, not literals", () => {
    // The numbers the page shows must be the numbers enforcement reads.
    expect(page).toContain("FREE_MONTHLY_CAP");
    expect(page).toContain("PRO_MONTHLY_INCLUDED");
    expect(page).not.toMatch(/["`'](2|10),000|["`']250/);
  });

  it("pins the dollar amounts the checkout charges", () => {
    // $20 monthly / $200 yearly, verified against the live Stripe price
    // objects (unit_amount 2000 / 20000, USD) on 2026-08-14. If the Stripe
    // prices ever change, this test is the reminder that the copy is a COPY
    // of that truth and must be re-verified against it, not just re-worded.
    // The amounts live in a plain module both the server-rendered cards and
    // the client checkout import (SCRUM-406), and nowhere else.
    const prices = readFileSync(join(__dirname, "price-label.ts"), "utf8");
    expect(prices).toContain('"$20"');
    expect(prices).toContain('"$200"');
    expect(ctas).not.toMatch(/"\$20"|"\$200"/);
    // The page and the yearly line on the card read the amounts from that
    // module rather than retyping them, so a price change is one edit.
    expect(page).toContain("PRICE_LABEL.monthly.amount");
    expect(page).toContain("PRICE_LABEL.yearly.amount");
    expect(page).not.toMatch(/\$20 a month|\$200 a year/);
    expect(ctas).not.toMatch(/\$200 a year/);
  });

  it("keeps the claims that must not be weakened", () => {
    expect(page).toContain("Every tier gets the full gateway");
    expect(page).toContain("no per-connector upsell");
    expect(page).toContain("Multi-account");
    // Kept, in the form that is true: the approval gate is the dashboard
    // Agent's. A call from the reader's own client goes straight to the tool
    // and that client decides whether to ask, so the claim names the Agent.
    // Both sentences also name a CONVERSATION with the Agent, because that is
    // where every write waits. A skill run a person starts asks only before
    // a step that would reach someone other than them, so "every write in
    // the Agent" with no scope would claim more than is true.
    expect(page).toContain("Approval before every write in an Agent conversation");
    expect(page).toContain("approval before every write in a dashboard Agent conversation");
  });

  /* SCRUM-290. "Runs included" with no number read as unmetered, and the
   * allowance is finite and enforced. The cards now state it, from the same
   * plan table enforcement reads. */
  it("the Free and Pro cards state the run allowance that billing/plans.ts enforces", () => {
    const free = planLimits("free");
    const pro = planLimits("pro");
    // Built from the plan table, whatever it holds.
    expect(freeAllowanceBullet()).toBe(
      `${free.monthlyIncluded.toLocaleString("en-US")} tool calls and ${free.agentRuns.toLocaleString("en-US")} agent runs a month, then a hard stop, never a surprise bill`
    );
    expect(proAllowanceBullet()).toBe(
      `${pro.monthlyIncluded.toLocaleString("en-US")} tool calls and ${pro.agentRuns.toLocaleString("en-US")} agent runs a month included`
    );
    expect(free.monthlyIncluded).toBe(FREE_MONTHLY_CAP);
    expect(free.agentRuns).toBe(FREE_MONTHLY_AGENT_RUNS);
    expect(pro.monthlyIncluded).toBe(PRO_MONTHLY_INCLUDED);
    // Free is a hard stop and says so; the word must go if that ever changes.
    expect(free.hardCap).toBe(true);
  });

  it("pins the published sentences, so a change to a plan number is a change someone reads", () => {
    // The test above would pass for ANY numbers. These are the words on the
    // page today; when plans.ts moves, this fails and the copy (and any image
    // or email quoting it) gets re-read rather than silently re-rendered.
    expect(freeAllowanceBullet()).toBe("250 tool calls and 40 agent runs a month, then a hard stop, never a surprise bill");
    expect(proAllowanceBullet()).toBe("10,000 tool calls and 400 agent runs a month included");
    expect(PRO_RUNS_BULLET).toBe("Skill and agent runs come out of that, no separate bill for the model");
  });

  it("the cards render those bullets, in order on the Pro card, and hold no run count of their own", () => {
    expect(cards).toContain("freeAllowanceBullet(),");
    const pro = cards.slice(cards.indexOf('name: "Pro"'), cards.indexOf('name: "Enterprise"'));
    // "that" in the second bullet refers to the first, so the order is copy.
    expect(pro.indexOf("proAllowanceBullet(),")).toBeGreaterThan(-1);
    expect(pro.indexOf("PRO_RUNS_BULLET,")).toBeGreaterThan(pro.indexOf("proAllowanceBullet(),"));
    const freeCard = cards.slice(cards.indexOf('name: "Free"'), cards.indexOf('name: "Pro"'));
    expect(freeCard).not.toContain("PRO_RUNS_BULLET");
    // No literal allowance anywhere in the page or the helper.
    for (const source of [page, cards, allowances]) {
      expect(source).not.toMatch(/\d[\d,]* (tool calls|agent runs)/);
    }
    expect(page).not.toMatch(/unlimited/i);
    expect(cards).not.toMatch(/unlimited/i);
    expect(allowances).not.toMatch(/unlimited/i);
  });

  it("Enterprise copy promises nothing we would have to build", () => {
    // The tier name is ruled; what would commit us operationally is copy.
    // Quote-only means no self-serve promises: none of these may appear.
    for (const banned of [/\bSSO\b/, /\bSAML\b/, /\bDPA\b/, /SOC ?2/i, /\bSLA/i, /dedicated support/i, /invoicing|PO terms/i]) {
      expect(page).not.toMatch(banned);
      expect(ctas).not.toMatch(banned);
      expect(cards).not.toMatch(banned);
    }
  });

  it("contains no em-dashes (house style)", () => {
    // File-wide on purpose, comments included: these files are copy-dense,
    // and comment prose next to copy is exactly what drifts into it.
    for (const source of [page, ctas, cards]) {
      expect(source).not.toContain("—");
      expect(source).not.toContain("&mdash;");
    }
  });
});

describe("comparison post pricing claims", () => {
  it("no longer names the retired 'Scale' tier or an unbuilt usage meter", () => {
    expect(comparisonPost).not.toMatch(/\bScale\b/);
    expect(comparisonPost).not.toMatch(/usage-based pricing/i);
  });
});
