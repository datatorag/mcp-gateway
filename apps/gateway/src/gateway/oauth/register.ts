import { randomUUID } from "node:crypto";
import { Router } from "express";
import type { Database } from "@datatorag-mcp/db";
import { oauthClients } from "@datatorag-mcp/db";
import { checkRedirectUris } from "./redirect-uri-rules";
import { cleanRegisteredClientName } from "../untrusted-text";
import { trackClientRegistered } from "../discovery-join";
import { trackRegistrationRefused } from "./funnel-events";

const GRANT_TYPES = ["authorization_code", "refresh_token"];
const RESPONSE_TYPES = ["code"];

/** What of `supported` a client asked for, or all of it when it asked for
 * none. RFC 7591 lets the server replace what it does not support and answer
 * with what it registered, so a client that asks for more still registers,
 * and nothing it sent is stored or sent back. */
function supportedOf(supported: string[], asked: unknown): string[] {
  const both = Array.isArray(asked) ? supported.filter((type) => asked.includes(type)) : [];
  return both.length > 0 ? both : supported;
}

/**
 * RFC 7591 — Dynamic Client Registration
 * MCP clients register themselves before starting the OAuth flow.
 */
export function createRegisterRouter(db: Database, opts: { salt?: string } = {}): Router {
  const router = Router();

  router.post("/oauth/register", async (req, res) => {
    const { redirect_uris, client_name, grant_types, response_types } = req.body ?? {};
    const grantTypes = supportedOf(GRANT_TYPES, grant_types);
    const responseTypes = supportedOf(RESPONSE_TYPES, response_types);

    // SCRUM-373: the code goes wherever the client registered, so what may
    // be registered is the rule (redirect-uri-rules.ts). RFC 7591 names the
    // error.
    const checked = checkRedirectUris(redirect_uris);
    if (!checked.ok) {
      // SCRUM-518: a client turned away here never reaches sign-in, so the
      // refusal is the only trace it leaves.
      trackRegistrationRefused(req, opts.salt ?? "", { reason: checked.reason, clientName: client_name });
      res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: checked.description,
      });
      return;
    }
    // Shown on the consent page, so stored cleaned and capped.
    const clientName = cleanRegisteredClientName(client_name);

    const clientId = randomUUID();

    // Public clients only: we never issue or verify a client secret, so every
    // registration is "none" regardless of what was requested (PKCE is the
    // protection). The response echoes the true registered method so a client
    // requesting client_secret_post learns it was registered public.
    const tokenEndpointAuthMethod = "none";

    try {
      await db.insert(oauthClients).values({
        clientId,
        redirectUris: checked.uris,
        clientName,
        grantTypes,
        responseTypes,
        tokenEndpointAuthMethod,
      });
    } catch (err) {
      // Recorded, then failed exactly as before.
      trackRegistrationRefused(req, opts.salt ?? "", { reason: "storage_failed", clientName: client_name });
      throw err;
    }

    // SCRUM-481: the client that discovered is the one registering, so this
    // carries the discovery's own id. See discovery-join.ts.
    trackClientRegistered(req, opts.salt ?? "", { clientId, clientName });

    res.status(201).json({
      client_id: clientId,
      redirect_uris: checked.uris,
      client_name: clientName,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: tokenEndpointAuthMethod,
    });
  });

  return router;
}
