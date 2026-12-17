/**
 * The gws-mcp plugin now answers an old-style gmail_create_draft or
 * gmail_update_draft call missing to or subject itself, in the words this
 * gateway refused it in before (its schemas no longer require the two, so the
 * refusal here no longer runs). The words it says are pinned in the plugin
 * against main's capture; this holds the gateway's rule to the same words, so
 * a change to the rule that would make the two layers disagree shows here.
 */

import path from "node:path";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { argumentRefusalText, validateArguments } from "./argument-validation";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const PINNED = JSON.parse(
  readFileSync(path.join(REPO_ROOT, "plugins/gws-mcp/src/tools/gmail-draft-refusals.fixtures.json"), "utf8")
) as Record<string, { tool: string; args: Record<string, unknown>; text: string }>;

/** The two tools' old required lists, as their registry rows held them. */
const OLD_REQUIRED: Record<string, string[]> = {
  gmail_create_draft: ["to", "subject"],
  gmail_update_draft: ["draft_id", "to", "subject"],
};

describe("the gateway's refusal rule says what the plugin now says for an old-style draft call", () => {
  for (const [key, pin] of Object.entries(PINNED).filter(([k]) => k !== "_note")) {
    it(key, () => {
      const required = OLD_REQUIRED[pin.tool];
      const properties = Object.fromEntries(["draft_id", "to", "subject", "body", "account"].map((n) => [n, { type: "string" }]));
      const v = validateArguments({ type: "object", properties, required }, pin.args, ["account"]);
      if (v.ok) throw new Error("the old schema passed a call missing a required argument");
      expect(argumentRefusalText(pin.tool, v, required)).toBe(pin.text);
    });
  }
});
