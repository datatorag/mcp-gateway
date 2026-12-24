import { randomBytes } from "node:crypto";
import { Router } from "express";
import { eq } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { oauthClients } from "@datatorag-mcp/db";
import { safeStringEqual } from "@datatorag-mcp/auth";
import { nonceMatches } from "./csrf";
import { oneShotCookie } from "@/lib/cookies";
import { findOrCreateGoogleUser, onNewUser, readGoogleSignIn } from "../signup";
import { cleanClientName, cleanRegisteredClientName } from "../untrusted-text";
import { hasConsent, issueAuthorizationCode, startConsent } from "./consent";
import { trackAuthorizeStarted, trackOauthAuthorized } from "../discovery-join";
import { trackOauthRefused, type OauthRefusalReason } from "./funnel-events";

// A redirect_uri is valid only if it's one the client registered. Shared by
// /authorize (up front) and /callback (re-checked, since `state` is user-supplied).
function redirectUriRegistered(
  registeredUris: string[] | undefined,
  redirectUri: string
): boolean {
  return (
    registeredUris?.some((uri) => safeStringEqual(uri, redirectUri)) ?? false
  );
}

/** An S256 code challenge: a SHA-256 digest as unpadded base64url. */
const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/**
 * OAuth2 Authorization Endpoint (MCP clients only)
 *
 * GET /oauth/authorize — validate client, redirect to Google
 * GET /oauth/callback — Google callback, issue auth code to MCP client
 */
export function createAuthorizeRouter(
  db: Database,
  config: {
    googleClientId: string;
    googleClientSecret: string;
    baseUrl: string;
    /** The leads salt, for the join keys on the authorization event
     * (SCRUM-481). Without it the keys are null. */
    salt?: string;
  }
): Router {
  const router = Router();
  const salt = config.salt ?? "";

  router.get("/oauth/authorize", async (req, res) => {
    // SCRUM-518: every refusal here is recorded with a fixed reason, naming
    // the client only once it is a registered one.
    const refused = (reason: OauthRefusalReason, client?: { clientId: string; clientName: string | null }) =>
      trackOauthRefused(req, salt, { step: "authorize", reason, ...client });

    const {
      client_id,
      redirect_uri,
      response_type,
      code_challenge,
      code_challenge_method,
      state,
      scope,
    } = req.query as Record<string, string>;

    if (response_type !== "code") {
      refused("unsupported_response_type");
      res.status(400).json({
        error: "unsupported_response_type",
        error_description: "Only 'code' response type is supported",
      });
      return;
    }

    if (!client_id || !redirect_uri || !code_challenge) {
      refused("missing_parameters");
      res.status(400).json({
        error: "invalid_request",
        error_description:
          "client_id, redirect_uri, and code_challenge are required",
      });
      return;
    }

    // Look up registered MCP client
    const [client] = await db
      .select()
      .from(oauthClients)
      .where(eq(oauthClients.clientId, client_id))
      .limit(1);

    if (!client) {
      refused("unknown_client");
      res.status(400).json({
        error: "invalid_client",
        error_description: "Unknown client_id",
      });
      return;
    }

    if (!redirectUriRegistered(client.redirectUris as string[], redirect_uri)) {
      refused("redirect_uri_not_registered", { clientId: client_id, clientName: client.clientName ?? null });
      res.status(400).json({
        error: "invalid_request",
        error_description: "redirect_uri not registered for this client",
      });
      return;
    }

    // The token endpoint checks every code against an S256 challenge, so any
    // other could only fail there, after the person has signed in and
    // approved. No method is taken as S256.
    const method = code_challenge_method || "S256";
    if (method !== "S256" || typeof code_challenge !== "string" || !S256_CHALLENGE.test(code_challenge)) {
      refused("missing_parameters", { clientId: client_id, clientName: client.clientName ?? null });
      res.status(400).json({
        error: "invalid_request",
        error_description:
          method !== "S256"
            ? "code_challenge_method must be S256"
            : "code_challenge must be a SHA-256 digest as 43 base64url characters",
      });
      return;
    }

    // CSRF: bind the Google round-trip to the browser that began it. The nonce
    // lives in an httpOnly cookie and is echoed inside `state`; the callback
    // requires the two to match, so an attacker can't hand a victim a crafted
    // /oauth/authorize link and have the resulting auth code land bound to the
    // victim's Google identity but redeemable by the attacker.
    const nonce = randomBytes(16).toString("base64url");

    // Store OAuth params in state and redirect to Google
    const oauthState = Buffer.from(
      JSON.stringify({
        client_id,
        redirect_uri,
        code_challenge,
        code_challenge_method: method,
        state,
        scope,
        nonce,
      })
    ).toString("base64url");

    res.cookie("mcp_oauth_nonce", nonce, oneShotCookie(config.baseUrl.startsWith("https")));

    const googleAuthUrl = new URL(
      "https://accounts.google.com/o/oauth2/v2/auth"
    );
    googleAuthUrl.searchParams.set("client_id", config.googleClientId);
    googleAuthUrl.searchParams.set(
      "redirect_uri",
      `${config.baseUrl}/oauth/callback`
    );
    googleAuthUrl.searchParams.set("response_type", "code");
    googleAuthUrl.searchParams.set("scope", "openid email profile");
    googleAuthUrl.searchParams.set("state", oauthState);
    googleAuthUrl.searchParams.set("prompt", "select_account");

    // SCRUM-503: the sign-in started, so one that never finishes is seen.
    trackAuthorizeStarted(req, salt, {
      clientId: client_id,
      clientName: client.clientName ?? null,
    });

    res.redirect(googleAuthUrl.toString());
  });

  // Google OAuth callback for MCP clients
  router.get("/oauth/callback", async (req, res) => {
    const {
      code: googleCode,
      state: oauthState,
      error: googleError,
    } = req.query as Record<string, string>;
    let client: { redirectUris: unknown; clientName: string | null } | undefined;
    let clientId: string | undefined;
    // SCRUM-518: as at authorize, with the client once the state names a
    // registered one.
    const refused = (reason: OauthRefusalReason) =>
      trackOauthRefused(req, salt, {
        step: "callback",
        reason,
        ...(client && clientId ? { clientId, clientName: client.clientName } : {}),
      });

    // Consume the one-shot nonce cookie up front, on every terminal path — a
    // nonce must never survive a failed callback to be replayed within its TTL.
    const cookieNonce = req.cookies?.mcp_oauth_nonce as string | undefined;
    res.clearCookie("mcp_oauth_nonce", { path: "/" });

    if (!googleCode || !oauthState) {
      // Google sends `error` instead of a code when the sign-in did not
      // happen; `access_denied` is the person backing out.
      refused(
        googleError === "access_denied" ? "google_denied" : googleError ? "google_error" : "missing_code_or_state"
      );
      res.status(400).send("Missing code or state from Google");
      return;
    }

    let params: {
      client_id: string;
      redirect_uri: string;
      code_challenge: string;
      code_challenge_method: string;
      state?: string;
      scope?: string;
      nonce?: string;
    };
    try {
      params = JSON.parse(Buffer.from(oauthState, "base64url").toString());
    } catch {
      refused("invalid_state");
      res.status(400).send("Invalid state parameter");
      return;
    }

    // CSRF: the state nonce must match the httpOnly cookie from /authorize.
    if (!nonceMatches(cookieNonce, params.nonce)) {
      refused("state_mismatch");
      res.status(400).send("Invalid or expired authorization request");
      return;
    }

    // Re-validate redirect_uri against the registered client — `state` is
    // user-supplied and must never be trusted to point the auth code anywhere.
    [client] = await db
      .select({ redirectUris: oauthClients.redirectUris, clientName: oauthClients.clientName })
      .from(oauthClients)
      .where(eq(oauthClients.clientId, params.client_id))
      .limit(1);
    clientId = params.client_id;
    if (
      !redirectUriRegistered(
        client?.redirectUris as string[] | undefined,
        params.redirect_uri
      )
    ) {
      refused("redirect_uri_not_registered");
      res.status(400).send("redirect_uri not registered for this client");
      return;
    }

    const signIn = await readGoogleSignIn({
      code: googleCode,
      clientId: config.googleClientId,
      clientSecret: config.googleClientSecret,
      redirectUri: `${config.baseUrl}/oauth/callback`,
    });
    if ("refused" in signIn) {
      const exchange = signIn.refused === "exchange";
      refused(exchange ? "google_token_exchange_failed" : "google_userinfo_failed");
      if (signIn.refused === "unverified") {
        res.status(403).send("Google has not verified this account's email address, so it cannot be used to sign in");
        return;
      }
      res.status(500).send(exchange ? "Failed to exchange Google auth code" : "Failed to fetch Google user info");
      return;
    }

    // A signup that starts in an MCP client gets what a dashboard signup
    // gets (SCRUM-89). There is no landing page to attribute, so the client's
    // registered name stands in, cleaned: it is the client's own claim.
    const { user, isNewUser } = await findOrCreateGoogleUser(db, signIn.user);
    if (isNewUser) {
      await onNewUser(db, user, {
        entry: "mcp_client",
        clientName: cleanClientName(client?.clientName),
      });
    }

    // SCRUM-481: the authorization reached a user, with the keys that join
    // it back to a discovery. See discovery-join.ts.
    trackOauthAuthorized(req, salt, {
      userId: user.id,
      clientId: params.client_id,
      clientName: client?.clientName ?? null,
      newUser: isNewUser,
    });

    // SCRUM-373: a client this user has approved before gets its code now;
    // any other gets the consent page first, and the code only on Approve.
    const flow = {
      clientId: params.client_id,
      redirectUri: params.redirect_uri,
      codeChallenge: params.code_challenge,
      codeChallengeMethod: params.code_challenge_method,
      state: params.state ?? null,
      scope: params.scope ?? null,
    };
    if (!(await hasConsent(db, user.id, params.client_id))) {
      await startConsent(db, res, {
        userId: user.id,
        email: user.email,
        // Cleaned again here: a registration from before SCRUM-373 was stored
        // as sent.
        clientName: cleanRegisteredClientName(client?.clientName),
        flow,
      });
      return;
    }
    res.redirect(await issueAuthorizationCode(db, user.id, flow));
  });

  return router;
}
