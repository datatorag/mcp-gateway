import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

/** Disconnect must tell Google before deleting our rows — best effort: a
 * revoke failure still disconnects locally, and the whole-service path
 * revokes every row's token, not just the first. Unless another user holds
 * the same Google account (SCRUM-180): their tokens are the same grant, so
 * only our rows go and the answer says so. */

const getSessionUserId = vi.fn();
vi.mock("@/lib/session", () => ({
  getSessionUserId: () => getSessionUserId(),
}));

const revokeGoogleToken = vi.fn();
vi.mock("@/lib/google-revoke", () => ({
  revokeGoogleToken: (token: string) => revokeGoogleToken(token),
}));

const selectResults: unknown[] = [];
const deleteCalls: unknown[] = [];
function chainable(result: unknown) {
  const p = Promise.resolve(result) as Promise<unknown> & Record<string, unknown>;
  // `returning` included: drizzle's delete/update expose it, and a stub that
  // omits a real method makes production code fail here for a reason that does
  // not exist in production.
  for (const m of ["from", "where", "leftJoin", "orderBy", "limit", "returning"]) {
    p[m] = () => p;
  }
  return p;
}
// The lock a writer takes first in its transaction; a test makes it time out.
const takeLock = vi.fn(async () => [] as unknown[]);
const tx = {
  execute: () => takeLock(),
  delete: (table: unknown) => {
    deleteCalls.push(table);
    return chainable([]);
  },
  update: () => {
    const c = chainable([]) as Record<string, unknown>;
    c.set = () => c;
    return c;
  },
  select: () => chainable(selectResults.shift() ?? []),
};
vi.mock("@/lib/db", () => ({
  db: {
    select: () => chainable(selectResults.shift() ?? []),
    delete: (table: unknown) => {
      deleteCalls.push(table);
      return chainable([]);
    },
    transaction: async (fn: (t: typeof tx) => Promise<void>) => fn(tx),
  },
}));

import { DELETE, PATCH } from "./route";
import { GENERIC_ERROR_MESSAGE } from "@/lib/errors";
import { sealedColumns } from "@/gateway/token-crypto";

/** A token row as the disconnect reads it: sealed (SCRUM-442), bound to the
 * session user and the row. */
function sealed(rowId: string, accessToken: string | null, refreshToken: string | null) {
  return { id: rowId, ...sealedColumns("service_connections", { userId: "user-1", rowId }, { accessToken, refreshToken }) };
}

const ACCOUNT_ID = "3f0c1d52-7a7e-4c1b-9d7a-5b8f4f5c2a10";

function request(query: string): NextRequest {
  return {
    nextUrl: new URL(`http://localhost/api/connections?${query}`),
  } as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  selectResults.length = 0;
  deleteCalls.length = 0;
  getSessionUserId.mockResolvedValue("user-1");
  revokeGoogleToken.mockResolvedValue(true);
});

describe("DELETE ?accountId= (single account)", () => {
  const ACCOUNT = {
    id: ACCOUNT_ID,
    serviceConnectionId: "conn-1",
    connectorType: "google-workspace",
    isDefault: false,
    accountEmail: "shared@example.com",
    externalAccountId: null,
  };

  function primeAccount(otherHolders: unknown[] = []) {
    // disconnectAccount's account lookup, its token lookup, then its
    // other-holder check.
    selectResults.push([ACCOUNT]);
    selectResults.push([sealed("conn-1", "access-1", "refresh-1")]);
    selectResults.push(otherHolders);
  }

  it("another user holds the same account: deletes ours, leaves the grant, and says so", async () => {
    primeAccount([{ id: "acct-of-user-2" }]);

    const res = await DELETE(request(`accountId=${ACCOUNT_ID}`));

    expect(res.status).toBe(200);
    expect(revokeGoogleToken).not.toHaveBeenCalled();
    expect(deleteCalls.length).toBeGreaterThan(0);
    expect(await res.json()).toEqual({
      ok: true,
      note: "Disconnected here. Another DataToRAG user still holds this account, so its Google Workspace access was not revoked.",
    });
  });

  it("the last holder: revokes, and the answer carries no note", async () => {
    primeAccount();

    const res = await DELETE(request(`accountId=${ACCOUNT_ID}`));

    expect(revokeGoogleToken).toHaveBeenCalledOnce();
    expect(await res.json()).toEqual({ ok: true });
  });

  it("revokes the refresh token, then deletes", async () => {
    primeAccount();

    const res = await DELETE(request(`accountId=${ACCOUNT_ID}`));

    expect(res.status).toBe(200);
    expect(revokeGoogleToken).toHaveBeenCalledExactlyOnceWith("refresh-1");
    expect(deleteCalls.length).toBeGreaterThan(0);
  });

  it("still deletes locally when the revoke fails", async () => {
    primeAccount();
    revokeGoogleToken.mockResolvedValue(false);

    const res = await DELETE(request(`accountId=${ACCOUNT_ID}`));

    expect(res.status).toBe(200);
    expect(deleteCalls.length).toBeGreaterThan(0);
  });

  it("falls back to the access token when no refresh token exists", async () => {
    selectResults.push([ACCOUNT]);
    selectResults.push([sealed("conn-1", "access-1", null)]);
    selectResults.push([]);

    await DELETE(request(`accountId=${ACCOUNT_ID}`));

    expect(revokeGoogleToken).toHaveBeenCalledExactlyOnceWith("access-1");
  });

  it("does not revoke for non-Google connectors", async () => {
    selectResults.push([
      {
        id: ACCOUNT_ID,
        serviceConnectionId: "conn-1",
        connectorType: "atlassian",
        isDefault: false,
      },
    ]);

    await DELETE(request(`accountId=${ACCOUNT_ID}`));

    expect(revokeGoogleToken).not.toHaveBeenCalled();
  });
});

describe("DELETE ?service= (whole service)", () => {
  it("skips the revoke only for the account another user holds", async () => {
    selectResults.push([
      { ...sealed("conn-1", "a-1", "r-1"), accountEmail: "shared@example.com", externalAccountId: null },
      { ...sealed("conn-2", "a-2", "r-2"), accountEmail: "mine@example.com", externalAccountId: null },
    ]);
    // The other-holder checks, one per row, in row order.
    selectResults.push([{ id: "acct-of-user-2" }]);
    selectResults.push([]);

    const res = await DELETE(request("service=google-workspace"));

    expect(revokeGoogleToken).toHaveBeenCalledExactlyOnceWith("r-2");
    expect(deleteCalls).toHaveLength(2);
    expect((await res.json()).note).toMatch(/^Disconnected here\. Another DataToRAG user still holds this account/);
  });

  it("revokes every row's token before deleting", async () => {
    selectResults.push([
      sealed("conn-1", "a-1", "r-1"),
      sealed("conn-2", "a-2", null),
      sealed("conn-3", null, null),
    ]);

    const res = await DELETE(request("service=google-workspace"));

    expect(res.status).toBe(200);
    expect(revokeGoogleToken).toHaveBeenCalledTimes(2);
    expect(revokeGoogleToken).toHaveBeenCalledWith("r-1");
    expect(revokeGoogleToken).toHaveBeenCalledWith("a-2");
    expect(deleteCalls).toHaveLength(2); // connected_accounts + service_connections
  });

  it("does not revoke for non-Google services", async () => {
    const res = await DELETE(request("service=atlassian"));

    expect(res.status).toBe(200);
    expect(revokeGoogleToken).not.toHaveBeenCalled();
    expect(deleteCalls).toHaveLength(2);
  });
});

/* A writer that cannot get its lock in time is refused by the database, and
 * its transaction rolls back. The routes answer that as they answer any
 * failed write: a 500 with the generic message, never `ok`. */
describe("a write that times out waiting for its lock", () => {
  const lockTimeout = () => Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    takeLock.mockRejectedValueOnce(lockTimeout());
  });

  it("DELETE ?accountId= answers the generic failure and deletes nothing", async () => {
    selectResults.push([{ id: ACCOUNT_ID, serviceConnectionId: "conn-1", connectorType: "atlassian", accountEmail: "a@example.test", externalAccountId: null }]);
    selectResults.push([sealed("conn-1", "access-1", null)]);
    selectResults.push([]);
    const res = await DELETE(request(`accountId=${ACCOUNT_ID}`));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: GENERIC_ERROR_MESSAGE });
    expect(deleteCalls).toHaveLength(0);
  });

  it("DELETE ?service= answers the generic failure and deletes nothing", async () => {
    const res = await DELETE(request("service=atlassian"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: GENERIC_ERROR_MESSAGE });
    expect(deleteCalls).toHaveLength(0);
  });

  it("PATCH setDefault answers the generic failure", async () => {
    selectResults.push([{ id: ACCOUNT_ID, connectorType: "atlassian" }]);
    const res = await PATCH({
      nextUrl: new URL("http://localhost/api/connections"),
      json: async () => ({ accountId: ACCOUNT_ID, setDefault: true }),
    } as unknown as NextRequest);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: GENERIC_ERROR_MESSAGE });
  });
});

describe("input the route cannot use", () => {
  const patch = (json: () => Promise<unknown>) =>
    PATCH({ nextUrl: new URL("http://localhost/api/connections"), json } as unknown as NextRequest);

  it("DELETE with an account id that is not a UUID answers 400 and deletes nothing", async () => {
    const res = await DELETE(request("accountId=not-an-id"));
    expect(res.status).toBe(400);
    expect(deleteCalls).toHaveLength(0);
  });

  it.each([
    ["no body", async () => Promise.reject(new SyntaxError("Unexpected end of JSON input"))],
    ["an id that is not a UUID", async () => ({ accountId: "not-an-id", setDefault: true })],
    ["a label, which it no longer writes", async () => ({ accountId: ACCOUNT_ID, label: "Work" })],
  ])("PATCH with %s answers 400", async (_, json) => {
    selectResults.push([{ id: ACCOUNT_ID, connectorType: "atlassian" }]);
    expect((await patch(json)).status).toBe(400);
  });

  it("PATCH setDefault on the user's own account still answers ok", async () => {
    selectResults.push([{ id: ACCOUNT_ID, connectorType: "atlassian" }]);
    const res = await patch(async () => ({ accountId: ACCOUNT_ID, setDefault: true }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
