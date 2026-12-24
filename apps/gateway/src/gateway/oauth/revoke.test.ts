import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";
import type { Database } from "@datatorag-mcp/db";
import { oauthAccessTokens, oauthRefreshTokens } from "@datatorag-mcp/db";

// SEC-3: revoking a refresh token must also revoke the family's live access
// tokens (otherwise a revoked client keeps a working bearer for up to 24h).

const capture = vi.fn();
vi.mock("../../lib/posthog-server", () => ({
  getPosthog: () => ({ capture }),
}));
const dropLinksForUser = vi.fn();
vi.mock("../file-download", () => ({ dropLinksForUser: (userId: string) => dropLinksForUser(userId) }));
vi.mock("../user-email", () => ({
  resolveUserEmail: async () => "owner@example.com",
  identityProps: () => ({}),
}));

import { createRevokeRouter } from "./revoke";

type UpdateSpy = ReturnType<typeof vi.fn>;

function build(
  row: Record<string, unknown> | undefined,
  onRevoked?: (userId: string) => void,
  commit: () => Promise<void> = async () => {},
  accessRow?: Record<string, unknown>
) {
  const update: UpdateSpy = vi.fn(() => ({
    set: () => ({ where: vi.fn().mockResolvedValue(undefined) }),
  }));
  const tx = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          for: () => ({
            limit: async () => [table === oauthAccessTokens ? accessRow : row].filter(Boolean),
          }),
        }),
      }),
    }),
    update,
  };
  const db = {
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
      const result = await cb(tx);
      await commit();
      return result;
    },
  } as unknown as Database;

  const router = createRevokeRouter(db, onRevoked ? { onRevoked } : undefined);
  const layer = router.stack.find(
    (l) => l.route?.path === "/oauth/revoke"
  );
  const handler = layer!.route!.stack[0].handle as (
    req: Request,
    res: Response
  ) => Promise<void>;
  return { handler, update };
}

function mockRes() {
  const res = {
    status: vi.fn(() => res),
    send: vi.fn(() => res),
  };
  return res as unknown as Response & { status: UpdateSpy; send: UpdateSpy };
}

const liveRow = {
  userId: "user-1",
  clientId: "mcp-client-1",
  familyId: "fam-1",
  revokedAt: null,
};

describe("POST /oauth/revoke", () => {
  beforeEach(() => vi.clearAllMocks());

  it("revokes both refresh tokens AND access tokens for the grant", async () => {
    const { handler, update } = build(liveRow);
    const res = mockRes();
    await handler(
      { body: { token: "raw-refresh", client_id: "mcp-client-1" } } as Request,
      res
    );

    const updatedTables = update.mock.calls.map((c) => c[0]);
    expect(updatedTables).toContain(oauthRefreshTokens);
    expect(updatedTables).toContain(oauthAccessTokens);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("does nothing when the client_id doesn't match the token's grant", async () => {
    const { handler, update } = build(liveRow);
    const res = mockRes();
    await handler(
      { body: { token: "raw-refresh", client_id: "someone-else" } } as Request,
      res
    );
    // Mismatched client → early return, no revocation of either table.
    expect(update).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("200s without touching the DB on a malformed request", async () => {
    const { handler, update } = build(liveRow);
    const res = mockRes();
    await handler({ body: { token: "" } } as Request, res);
    expect(update).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  // SEC-8: revocation must also tear down the user's live MCP sessions —
  // DB-side revocation alone can't reach an already-open SSE stream.
  it("fires onRevoked with the grant's userId after a successful revoke", async () => {
    const onRevoked = vi.fn();
    const { handler } = build(liveRow, onRevoked);
    await handler(
      { body: { token: "raw-refresh", client_id: "mcp-client-1" } } as Request,
      mockRes()
    );
    expect(onRevoked).toHaveBeenCalledWith("user-1");
  });

  it("drops links and sends the event only once the revoke has committed", async () => {
    const atCommit = vi.fn(() => {
      expect(dropLinksForUser).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
    });
    const { handler } = build(liveRow, undefined, async () => atCommit());
    await handler({ body: { token: "raw-refresh", client_id: "mcp-client-1" } } as Request, mockRes());
    expect(atCommit).toHaveBeenCalledTimes(1);
    expect(dropLinksForUser).toHaveBeenCalledWith("user-1");
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0][0]).toMatchObject({
      distinctId: "user-1",
      properties: { clientId: "mcp-client-1", familyId: "fam-1" },
    });
  });

  it("of a refresh token drops the user's links and closes their sessions", async () => {
    const onRevoked = vi.fn();
    const { handler } = build(liveRow, onRevoked);
    await handler({ body: { token: "raw-refresh", client_id: "mcp-client-1" } } as Request, mockRes());
    expect(dropLinksForUser.mock.calls).toEqual([["user-1"]]);
    expect(onRevoked.mock.calls).toEqual([["user-1"]]);
  });

  // A client may revoke its old access token after every refresh. The user's
  // other clients and open links are not part of that.
  it("of an access token records the event, and leaves the user's links and sessions", async () => {
    const onRevoked = vi.fn();
    const access = { id: "at-1", userId: "user-1", clientId: "mcp-client-1" };
    const { handler, update } = build(undefined, onRevoked, undefined, access);
    const res = mockRes();
    await handler({ body: { token: "raw-access", client_id: "mcp-client-1" } } as Request, res);
    expect(update.mock.calls.map((c) => c[0])).toEqual([oauthAccessTokens]);
    expect(capture.mock.calls.map((c) => c[0])).toMatchObject([
      { distinctId: "user-1", properties: { clientId: "mcp-client-1", familyId: null } },
    ]);
    expect(dropLinksForUser).not.toHaveBeenCalled();
    expect(onRevoked).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("does neither when the revoke did not commit", async () => {
    const onRevoked = vi.fn();
    const { handler } = build(liveRow, onRevoked, async () => {
      throw new Error("db down");
    });
    await expect(
      handler({ body: { token: "raw-refresh", client_id: "mcp-client-1" } } as Request, mockRes())
    ).rejects.toThrow("db down");
    expect(dropLinksForUser).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(onRevoked).not.toHaveBeenCalled();
  });

  it.each([
    ["a token that is not a string", { token: { a: 1 }, client_id: "mcp-client-1" }],
    ["a client id that is not a string", { token: "raw-refresh", client_id: ["mcp-client-1"] }],
  ])("200s without touching the DB on %s", async (_what, body) => {
    const { handler, update } = build(liveRow);
    const res = mockRes();
    await handler({ body } as Request, res);
    expect(update).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("does NOT fire onRevoked for unknown tokens or mismatched clients", async () => {
    const onRevoked = vi.fn();
    const { handler: unknownToken } = build(undefined, onRevoked);
    await unknownToken(
      { body: { token: "nope", client_id: "mcp-client-1" } } as Request,
      mockRes()
    );
    const { handler: wrongClient } = build(liveRow, onRevoked);
    await wrongClient(
      { body: { token: "raw-refresh", client_id: "someone-else" } } as Request,
      mockRes()
    );
    expect(onRevoked).not.toHaveBeenCalled();
  });
});
