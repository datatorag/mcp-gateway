/**
 * The accounts a skill run's message lists: one lookup, read by the Agent
 * page, the chat route, and the scheduled run's engine.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@datatorag-mcp/db";

const listConnectedAccounts = vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []);
vi.mock("../connected-accounts", () => ({
  listConnectedAccounts: (...args: unknown[]) => listConnectedAccounts(...args),
}));
const isAdmin = vi.fn(async (..._args: unknown[]) => false);
vi.mock("../admin", () => ({ isAdmin: (...args: unknown[]) => isAdmin(...args) }));

import { runAccountsFor } from "./run-accounts";

const db = {} as Database;
const USER = "user-1";

const ROWS = [
  { connectorType: "notion", accountEmail: "notes@example.com", isDefault: true },
  { connectorType: "google-workspace", accountEmail: "b@example.com", isDefault: false },
  { connectorType: "slack", accountEmail: "slack-a@example.com", isDefault: true },
  { connectorType: "google-workspace", accountEmail: "a@example.com", isDefault: true },
];

describe("runAccountsFor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listConnectedAccounts.mockResolvedValue(ROWS);
    isAdmin.mockResolvedValue(false);
  });

  it("lists the viewer's own accounts in the run message's order", async () => {
    isAdmin.mockResolvedValue(true);
    expect(await runAccountsFor(db, USER)).toEqual([
      { service: "google-workspace", email: "a@example.com", isDefault: true },
      { service: "google-workspace", email: "b@example.com", isDefault: false },
      { service: "notion", email: "notes@example.com", isDefault: true },
      { service: "slack", email: "slack-a@example.com", isDefault: true },
    ]);
    expect(listConnectedAccounts).toHaveBeenCalledWith(db, USER);
  });

  it("leaves out a restricted service's account for a user who is not entitled to it", async () => {
    const accounts = await runAccountsFor(db, USER);
    expect(accounts.map((a) => a.email)).toEqual(["a@example.com", "b@example.com", "notes@example.com"]);
  });

  it("reads no role when no restricted service is connected", async () => {
    listConnectedAccounts.mockResolvedValue(ROWS.filter((r) => r.connectorType !== "slack"));
    await runAccountsFor(db, USER);
    expect(isAdmin).not.toHaveBeenCalled();
  });

  it("fails when an entitlement cannot be read, and never answers with a shorter list", async () => {
    isAdmin.mockRejectedValue(new Error("role read failed"));
    await expect(runAccountsFor(db, USER)).rejects.toThrow("role read failed");
  });
});
