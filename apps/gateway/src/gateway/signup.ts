import { eq } from "drizzle-orm";
import type { Database } from "@datatorag-mcp/db";
import { users } from "@datatorag-mcp/db";
import type { Attribution } from "../lib/attribution";
import { persistAcquisition } from "./attribution";
import { trackSignup, type SignupSource } from "./track";
import { sendWelcomeEmail } from "./lifecycle";
import { notifySignup } from "./signup-alert";
import { GOOGLE_TOKEN_URL, GOOGLE_USERINFO_URL } from "./connectors/google/oauth";
import { providerDeadline } from "./provider-deadline";

type User = typeof users.$inferSelect;

/** Where a signup started (SCRUM-89). The dashboard has a landing page to
 * attribute; an MCP client (Claude, Claude Code, Cursor) has only the name it
 * registered with, which is the client's own claim. */
export type SignupEntry =
  | { entry: "dashboard"; attribution: Attribution | null; skill: string | null }
  | { entry: "mcp_client"; clientName: string | null };

/** A person Google signed in, at an address Google says it verified. The
 * address is the key a user is found by, so an unverified one is nobody's. */
export type GoogleUser = { email: string; verified_email: true; name?: string; picture?: string };

/**
 * Who a Google sign-in's code belongs to, for both callbacks: the dashboard's
 * and an MCP client's. Never throws: a call that fails or does not answer in
 * time is the same refusal as one Google refused, named by its step.
 */
export async function readGoogleSignIn(opts: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}): Promise<{ user: GoogleUser } | { refused: "exchange" | "profile" | "unverified" }> {
  let step: "exchange" | "profile" = "exchange";
  try {
    const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: opts.code,
        client_id: opts.clientId,
        client_secret: opts.clientSecret,
        redirect_uri: opts.redirectUri,
        grant_type: "authorization_code",
      }),
      signal: providerDeadline(),
    });
    if (!tokenRes.ok) {
      console.error("[auth] sign-in code exchange failed:", tokenRes.status);
      return { refused: step };
    }
    const { access_token } = (await tokenRes.json()) as { access_token: string };

    step = "profile";
    const profileRes = await fetch(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${access_token}` },
      signal: providerDeadline(),
    });
    if (!profileRes.ok) {
      console.error("[auth] sign-in profile read failed:", profileRes.status);
      return { refused: step };
    }
    const { email, verified_email, name, picture } = (await profileRes.json()) as Partial<
      Omit<GoogleUser, "verified_email">
    > & { verified_email?: unknown };
    if (typeof email !== "string" || email === "") {
      console.error("[auth] sign-in profile has no email address");
      return { refused: step };
    }
    if (verified_email !== true) {
      console.error("[auth] sign-in refused: Google has not verified the address");
      return { refused: "unverified" };
    }
    return { user: { email, verified_email, name, picture } };
  } catch (err) {
    // The name alone: "TimeoutError", or what the network failed with.
    console.error(`[auth] sign-in ${step} call failed:`, err instanceof Error ? err.name : "unknown");
    return { refused: step };
  }
}

/**
 * The user for a Google sign-in, created when there is none. `isNewUser` is
 * true for exactly one caller per email: the insert is the claim, so two
 * first sign-ins racing from two clients cannot both run the signup side
 * effects.
 */
export async function findOrCreateGoogleUser(
  db: Database,
  googleUser: GoogleUser
): Promise<{ user: User; isNewUser: boolean }> {
  const [existing] = await db.select().from(users).where(eq(users.email, googleUser.email)).limit(1);
  if (existing) return { user: existing, isNewUser: false };
  const [created] = await db
    .insert(users)
    .values({
      email: googleUser.email,
      name: googleUser.name ?? null,
      emailVerified: googleUser.verified_email,
      avatarUrl: googleUser.picture ?? null,
    })
    .onConflictDoNothing({ target: users.email })
    .returning();
  if (created) return { user: created, isNewUser: true };
  const [winner] = await db.select().from(users).where(eq(users.email, googleUser.email)).limit(1);
  return { user: winner, isNewUser: false };
}

/**
 * Everything a new user gets, whichever door they came in by: the durable
 * acquisition copy, the signup event, the welcome email and the #leads post.
 * Called once, by the caller that created the user. Nothing here throws into
 * the sign-in.
 */
export async function onNewUser(db: Database, user: User, signup: SignupEntry): Promise<void> {
  const attribution = signup.entry === "dashboard" ? signup.attribution : null;
  const source: SignupSource =
    signup.entry === "dashboard"
      ? { entry: "dashboard" }
      : { entry: "mcp_client", clientName: signup.clientName };
  // Durable copy first: a session id joins only while the analytics session
  // row survives its retention window, a column on the user does not expire.
  await persistAcquisition(db, user.id, attribution);
  // SCRUM-223: the campaign funnel's slug rides on the signup event.
  trackSignup(
    user.id,
    user.email,
    user.name,
    attribution,
    { skill: signup.entry === "dashboard" ? signup.skill : null },
    source
  );
  void sendWelcomeEmail({
    email: user.email,
    name: user.name,
    createdAt: user.createdAt,
    plan: user.plan,
  });
  void notifySignup(
    db,
    { id: user.id, email: user.email, name: user.name, createdAt: user.createdAt },
    source
  );
}
