/**
 * The pin against CAPTURED output: `fixtures/parity-captured.json` was
 * written by `parity-capture.ts` running against the code before the access
 * view (its `_source` names the commit). This test seeds the same fixed world
 * in a fresh Postgres, captures it through today's code, and compares the
 * two byte for byte: every user's tools/list answer, offered services,
 * initialize instructions, and the gate outcome of every registry-snapshot
 * tool and built-in.
 *
 * `access-parity.test.ts` compares against a copy of the old deciding code;
 * this compares against what that code actually answered.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";
import { getTestDb, isDockerAvailable, stopTestDb } from "../../test-utils/db";

vi.mock("../../lib/posthog-server", () => ({ getPosthog: () => null, shutdownPosthog: vi.fn() }));
vi.mock("../../lib/slack", () => ({ sendSlack: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/brevo", () => ({ isInternalEmail: () => false }));
vi.mock("../billing/enforce", async () => {
  const { parityAllowance } = await import("./parity-capture-stubs");
  return { checkCallAllowance: vi.fn(async (db: unknown, userId: string) => parityAllowance(db, userId)) };
});
vi.mock("../upstream-tools", async (orig) => {
  const { PARITY_VENDOR_TOOLS } = await import("./parity-capture-stubs");
  return { ...(await orig<typeof import("../upstream-tools")>()), listUpstreamTools: vi.fn(async () => PARITY_VENDOR_TOOLS) };
});

const { CAPTURE_ALLOWLIST, captureWorld, seedCaptureWorld } = await import("./parity-capture");
const { PARITY_SCRAPE_ENV } = await import("./parity-capture-stubs");

describe.skipIf(!isDockerAvailable())("personal space: the captured answers, byte for byte", () => {
  let db: Database;
  const keys = ["GWS_RUN_ALLOWED_ACCOUNTS", ...Object.keys(PARITY_SCRAPE_ENV)] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

  beforeAll(async () => {
    db = await getTestDb();
    await seedCaptureWorld(db);
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = CAPTURE_ALLOWLIST;
    // The scrape built-ins are served only when configured; the capture was
    // made with these placeholders set.
    Object.assign(process.env, PARITY_SCRAPE_ENV);
  }, 120_000);

  afterAll(async () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await stopTestDb();
  });

  it("answers every user exactly as the captured file says", { timeout: 120_000 }, async () => {
    const captured = readFileSync(join(__dirname, "fixtures", "parity-captured.json"), "utf8");
    expect(await captureWorld(db)).toBe(captured);
  });
});
