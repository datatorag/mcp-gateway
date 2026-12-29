import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The security docs page says that the privacy policy lists every company that
 * receives data. A new provider is added to the policy and to this list in the
 * change that starts sending it data.
 */
const RECIPIENTS = [
  "Anthropic",
  "PostHog",
  "Stripe",
  "Slack",
  "Google Ads",
  "Brevo",
  "Amazon Web Services",
  "Neon",
  "Cloudflare",
  "Google",
  "YouTube",
];

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

/** The section on providers, from its label to the next heading. */
const providers = read("src/app/privacy/page.tsx")
  .split("Providers we use to run DataToRAG.")[1]
  .split("<h2")[0];

describe("the companies that receive data", () => {
  it("are what the security page sends a reader to the policy for", () => {
    expect(read("content/docs/security.md")).toContain("lists every company that receives data");
  });

  it.each(RECIPIENTS)("%s is named in the policy", (company) => {
    expect(providers).toContain(`<strong>${company}</strong>`);
  });

  it("include one for marketing, so the policy does not deny it", () => {
    expect(providers.replace(/\s+/g, " ")).toContain(
      "Apart from Google Ads, we do not share it with third parties for marketing purposes."
    );
  });
});
