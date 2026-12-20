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
  const { PARITY_ALLOWANCE } = await import("./parity-capture-stubs");
  return { checkCallAllowance: vi.fn(async () => ({ allowed: false, message: PARITY_ALLOWANCE })) };
});
vi.mock("../upstream-tools", async (orig) => {
  const { PARITY_VENDOR_TOOLS } = await import("./parity-capture-stubs");
  return { ...(await orig<typeof import("../upstream-tools")>()), listUpstreamTools: vi.fn(async () => PARITY_VENDOR_TOOLS) };
});

const { CAPTURE_ALLOWLIST, captureWorld, seedCaptureWorld } = await import("./parity-capture");

describe.skipIf(!isDockerAvailable())("personal space: the captured answers, byte for byte", () => {
  let db: Database;
  const savedList = process.env.GWS_RUN_ALLOWED_ACCOUNTS;

  beforeAll(async () => {
    db = await getTestDb();
    await seedCaptureWorld(db);
    process.env.GWS_RUN_ALLOWED_ACCOUNTS = CAPTURE_ALLOWLIST;
  }, 120_000);

  afterAll(async () => {
    if (savedList === undefined) delete process.env.GWS_RUN_ALLOWED_ACCOUNTS;
    else process.env.GWS_RUN_ALLOWED_ACCOUNTS = savedList;
    await stopTestDb();
  });

  it("answers every user exactly as the captured file says", { timeout: 120_000 }, async () => {
    const captured = readFileSync(join(__dirname, "fixtures", "parity-captured.json"), "utf8");
    expect(await captureWorld(db)).toBe(captured);
  });
});
