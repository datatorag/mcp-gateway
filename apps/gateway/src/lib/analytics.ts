import { CONNECTOR_REGISTRY } from "@/gateway/connectors/registry";

export const EVENTS = {
  /** EVERY tool call, from every surface. There is deliberately no second
   * event name: origin travels as the `surface` property, with `run_id` set
   * when the call belongs to an agent run. A parallel event would split the
   * same measurement across two streams that cannot be summed.
   *
   * CUTOVER RULE, stated once and referenced rather than repeated: rows from
   * before this change have no `surface` at all, so a query spanning it must
   * read absent as "mcp", and the agent surface's old name must be unioned in.
   * The canonical statement of that rule lives in `gateway/digest.ts`. */
  TOOL_CALL: "tool_call",
  FIRST_TOOL_CALL: "first_tool_call",
  USER_SIGNED_UP: "user_signed_up",
  USER_LOGGED_IN: "user_logged_in",
  ACCOUNT_CONNECTED: "account_connected",
  /** SCRUM-500: a connection was removed, sent once per connection after its
   * rows are gone. `provider`, `account_email`, `trigger`
   * (`dashboard_button`, `agent_tool`, or `service_wide`), `grant_complete`
   * and `missing_scopes` as `account_connected` reads them,
   * `connected_for_seconds`, `tool_calls_made`, and
   * `revoke_skipped_shared`, with the same identity fields as
   * `account_connected`. An Atlassian disconnect also carries
   * `atlassian_revoke_outcome`: the HTTP status of the one revoke request
   * sent, as a string, or `timeout`, `network_error`, `skipped_shared`,
   * `no_token`, or `not_configured`. Never a token or the response. */
  ACCOUNT_DISCONNECTED: "account_disconnected",
  /** SCRUM-480: the answer to "How did you find DataToRAG?" on the signup
   * landing, or its skip, beside the measured `acquisition_*` fields. */
  ACQUISITION_SELF_REPORTED: "acquisition_self_reported",
  /** SCRUM-149: a connect whose consent granted zero services, refused before
   * anything was written. Deliberately not an `account_connected` property:
   * that event firing means a connection exists, and a refusal is the
   * opposite claim. */
  CONNECT_REFUSED: "account_connect_refused",
  /** SCRUM-363: a connect found the account already held by another
   * DataToRAG user. `service` and `resolution` (`shown`, then
   * `signed_in_other` or `connected_anyway`), with the acting user's own
   * identity like every event; never the other user's email or the address
   * of the account being connected. */
  ACCOUNT_CONNECT_DUPLICATE: "account_connect_duplicate",
  /** SCRUM-466: a one-click connect link was made, by a not-connected tool
   * result or the connect tool (`path: tool_result`) or a URL elicitation
   * (`path: elicitation`). `provider`, `path`, `client_name`; no email. */
  CONNECT_LINK_ISSUED: "connect_link_issued",
  CALL_HELD_FOR_USER: "call_held_for_user",
  HELD_CALL_ANSWERED: "held_call_answered",
  /** SCRUM-466: a connect stored its account. `path` is the link's, or
   * `website` for a connect that did not start from a link, which is the
   * baseline the chat paths are read against. `provider`, `path`,
   * `client_name` (null for `website`); no email. */
  CONNECT_COMPLETED: "connect_completed",
  /** SCRUM-96: a connect with no return path landed in the agent and the
   * landing rendered. `service` only. */
  CONNECT_LANDING_SHOWN: "connect_landing_shown",
  CONNECTOR_ADDED: "connector_added",
  CONNECTOR_REMOVED: "connector_removed",
  /** SCRUM-147: the default-account switch. `service` says which connector,
   * `source` which surface offered the control (same values as the
   * CONNECT_CARD_CLICKED series). The write itself is the PATCH; this is the
   * click that confirmed it. */
  DEFAULT_ACCOUNT_CHANGED: "default_account_changed",
  COPY_MCP_CONFIG: "copy_mcp_config",
  /** SCRUM-503: the "Add to your agent" block (`components/add-to-agent.tsx`),
   * one series for every place it is mounted. Each carries `placement` (where
   * the block is: `agent`, `agent_chat`, `after_first_answer`, `home`,
   * `docs`, `site_home`, `blog`, `landing`, `page`) and, past the first,
   * `client` (a `ClientId` from
   * lib/mcp-clients).
   * - SHOWN: once per page view, when the block is first half on screen;
   *   with `signed_in`, and `client`, the one it opened on.
   * - CLIENT_PICKED: a different client chosen.
   * - ACTION: the step's button pressed; `action` is `link` for a client's
   *   own add link and `copy` for a copied config. A copy also fires
   *   COPY_MCP_CONFIG with `source: <placement>_<client>`, so the
   *   config-copy series stays whole.
   * They replace SCRUM-482's `client_card_install_clicked`, which the home's
   * cards sent until the block replaced them.
   * - DISMISSED (SCRUM-518): the Agent page's card after the first answer
   *   that used a tool (`placement: after_first_answer`) was closed; it
   *   stays closed in that browser. */
  ADD_TO_AGENT_SHOWN: "add_to_agent_shown",
  ADD_TO_AGENT_CLIENT_PICKED: "add_to_agent_client_picked",
  ADD_TO_AGENT_ACTION: "add_to_agent_action",
  ADD_TO_AGENT_DISMISSED: "add_to_agent_dismissed",
  /** SCRUM-506: a press on any item of the site's main navigation, on a
   * desktop or in the phone sheet. Props: `group` (`product`, `solutions`,
   * `resources`, `top` for the plain links, `account` for Log in and the
   * call to action) and `item` (the item's id in `lib/site-nav.ts`). */
  NAV_ITEM_CLICKED: "nav_item_clicked",
  SKILL_COPIED: "skill_copied",
  /** SCRUM-514: the prompt on a use case's page was copied. Prop:
   * `use_case` (the record's slug). */
  USE_CASE_PROMPT_COPIED: "use_case_prompt_copied",
  /** SCRUM-223: the campaign funnel, one event per hop, every one carrying
   * `skill` (the slug). The public page's CTA, the dashboard list's Run, and
   * the run starting in the agent. The login, connect and agent_run events
   * carry the slug as an added property rather than as new events. These are
   * INTENT events: activation stays "first tool_call per person" and a skill
   * run is never substituted for it. */
  SKILL_RUN_CTA_CLICKED: "skill_run_cta_clicked",
  SKILL_RUN_CLICKED: "skill_run_clicked",
  SKILL_RUN_STARTED: "skill_run_started",
  /** SCRUM-224: the catalogue over MCP. A search, and a skill handed to a
   * client session by prompt or by tool. */
  SKILL_SEARCHED: "skill_searched",
  SKILL_APPLIED: "skill_applied",
  /** A download link was used and a file was sent (SCRUM-420). Carries the
   * byte count and whether the send finished; never the name, the hash or
   * the link. The call that made the link is an ordinary `tool_call`. */
  FILE_DOWNLOADED: "file_downloaded",
  /** SCRUM-144: the subscription lifecycle, server-side from the Stripe
   * webhook, distinct id the user id. Properties are `plan` and `interval`
   * (`month` or `year`) and nothing else: no amount, no Stripe id. Started
   * fires for a user's first subscription only; changed when the interval
   * moves; cancelled when a cancellation is scheduled or a subscription is
   * deleted without one; ended when it is deleted. Each fires once per
   * Stripe event, after the webhook's own claim commits. */
  SUBSCRIPTION_STARTED: "subscription_started",
  SUBSCRIPTION_CHANGED: "subscription_changed",
  SUBSCRIPTION_CANCELLED: "subscription_cancelled",
  SUBSCRIPTION_ENDED: "subscription_ended",
  /** Scheduled skill runs (SCRUM-225). */
  SKILL_SCHEDULED: "skill_scheduled",
  SKILL_SCHEDULE_PAUSED: "skill_schedule_paused",
  SKILL_SCHEDULE_RESUMED: "skill_schedule_resumed",
  SKILL_SCHEDULE_DELETED: "skill_schedule_deleted",
  SKILL_RUN_FINISHED: "skill_run_finished",
  /** A skill run's call was refused before dispatch because it would reach
   * someone other than the user. Server-side, distinct id the user id.
   * Props: `tool` (the name the tool is listed under) and `skill` (the slug),
   * and nothing else: no argument, no address. */
  SKILL_CALL_HELD: "skill_call_held",
  /** User-owned skills (SCRUM-226). */
  SKILL_CREATED: "skill_created",
  SKILL_UPDATED: "skill_updated",
  SKILL_FORKED: "skill_forked",
  SKILL_DELETED: "skill_deleted",
  MCP_REQUEST_RECEIVED: "mcp_request_received",
  MCP_SESSION_INITIALIZED: "mcp_session_initialized",
  MCP_AUTH_FAILED: "mcp_auth_failed",
  MCP_TOOLS_LISTED: "mcp_tools_listed",
  /** SCRUM-481: one unauthenticated discovery request on /mcp (initialize,
   * tools/list, ...), under a salted hash of IP plus user agent with no
   * person profile. `authenticated` is false. */
  MCP_DISCOVERY: "mcp_discovery",
  /** SCRUM-481: an MCP client registered itself (/oauth/register), with the
   * same discovery id and peer hash as `mcp_discovery`, so a discovery joins
   * to the client id it then signed in with. */
  MCP_CLIENT_REGISTERED: "mcp_client_registered",
  /** SCRUM-481: an MCP client's authorization request reached a user
   * (`/oauth/callback`), under the user id, with `client_id`, `new_user`
   * and the browser's discovery id and peer hash. */
  MCP_OAUTH_AUTHORIZED: "mcp_oauth_authorized",
  /** SCRUM-503: an MCP client sent its user's browser to sign in
   * (`/oauth/authorize`, a valid request, before Google), with `client_id`,
   * `client_name` and the browser's discovery id and peer hash, and no user
   * yet. Followed by `mcp_oauth_authorized` when the sign-in finished; a
   * start with none after it is a sign-in that stopped. */
  MCP_OAUTH_STARTED: "mcp_oauth_started",
  /** SCRUM-518: the steps between a copied config and a connected client,
   * so a per-client funnel reads discovery, metadata read, registered,
   * authorize started, consent, connected. No content and no token in any of
   * them; the ones before a user exists are under the request's discovery id
   * with no person profile (`oauth/funnel-events.ts`).
   * - METADATA_READ: a GET of an OAuth metadata document, served or not
   *   (`document`, `found`, `status`, `path`, `user_agent`). At most
   *   `METADATA_READ_EVENTS_PER_MINUTE` per address.
   * - CLIENT_REGISTRATION_REFUSED: `/oauth/register` turned a client away
   *   (`reason`, a fixed code; `client_name`, cleaned and cut, or null).
   * - OAUTH_REFUSED: a 400 or 500 at `step` `authorize`, `callback` or
   *   `consent`, with a fixed `reason`, and the client when it is known. At
   *   `dashboard_sign_in` it is our own site's sign-in, and names no client.
   * - CONSENT_DENIED: the user pressed Deny on the consent page; theirs.
   * - CLIENT_CONNECTED: a code exchanged for tokens; the user's, with
   *   `client_name` and `first_outside_client`. */
  MCP_METADATA_READ: "mcp_metadata_read",
  MCP_CLIENT_REGISTRATION_REFUSED: "mcp_client_registration_refused",
  MCP_OAUTH_REFUSED: "mcp_oauth_refused",
  MCP_CONSENT_DENIED: "mcp_consent_denied",
  MCP_CLIENT_CONNECTED: "mcp_client_connected",
  DOCS_VIEWED: "docs_viewed",
  DOCS_CTA_CLICKED: "docs_cta_clicked",
  /** SCRUM-408: a click that starts Google sign-in, from any call to action
   * on the site. It replaced the pageview of the login page as the first
   * step of the sign-in funnel when that page stopped being on the way; the
   * last step is still the server's `user_signed_up` / `user_logged_in`.
   * `page` is the path the click was on, `cta` the button's own name when it
   * has one, `has_next` whether it returns somewhere specific. */
  SIGNIN_STARTED: "signin_started",
  /** A pricing-page CTA click. `cta` says which ("free" | "pro"), and for
   * "pro" the `interval` property carries the selected billing interval. A
   * click is the start of the funnel, not a subscription: the authoritative
   * "did they subscribe" signal is the person's own row in `subscriptions`.
   * `users.plan` is Pro for somebody with a seat on a team too. */
  PRICING_CTA_CLICKED: "pricing_cta_clicked",
  /** SCRUM-231: one click on the promo banner, with the page; never a show. */
  PROMO_BANNER_CLICKED: "promo_banner_clicked",
  /** The dashboard's "Manage billing" click. A click means intent to reach
   * the Stripe portal, nothing more; plan changes are reported by the
   * subscription webhooks, never inferred from this. */
  BILLING_PORTAL_CLICKED: "billing_portal_clicked",
  OAUTH_REFRESH_SUCCEEDED: "oauth_refresh_succeeded",
  OAUTH_REFRESH_REPLAY: "oauth_refresh_replay",
  OAUTH_REFRESH_EXPIRED: "oauth_refresh_expired",
  OAUTH_TOKEN_REVOKED: "oauth_token_revoked",
  /** A user removed an app they approved, on the Connections page: its
   * tokens revoked and its approval deleted. Sent once per removal that
   * changed something, from the server. `client_id` only (the registration's
   * id, as `oauth_token_revoked` carries); never the name the app gave
   * itself, and never a token. */
  APPROVED_APP_REMOVED: "approved_app_removed",
  /** SCRUM-190: a provider (Google, Atlassian, Notion) refused to refresh a
   * connection's token. Not `oauth_refresh_expired`, which is our own grant
   * to an MCP client. `service`, `reason` (a fixed code), `kind` (permanent
   * or transient), `consecutive_permanent` and `reconnect_needed`; never the
   * account email, a token, or the provider's body. Of the provider's answer,
   * for every provider: `http_status` (null when there was no response),
   * `provider_error` (what it called the refusal, kept only in a code's
   * shape, else null), and `error_description` (redacted and capped at 120
   * characters; `[too-long]` in place of one over 2,000 characters; or
   * null). All three are absent when the gateway had no answer in hand: a
   * fault of its own, or a 2xx body it could not read. */
  SERVICE_REFRESH_FAILED: "service_refresh_failed",
  /** One agent turn. Emitted SERVER-SIDE, where the run id is minted, so it
   * can carry `run_id` and so it counts every run rather than only the ones
   * started from a particular button. */
  AGENT_RUN: "agent_run",
  /** First ever agent run for this user. Activation for the agent surface,
   * separate from `first_tool_call` which means a real MCP client reached the
   * gateway and which lifecycle email and the digest already key off. */
  FIRST_AGENT_RUN: "first_agent_run",
  /** A user LANDED on the Agent as their post-login destination, rather than
   * navigating to it. Separates the "landed on Agent" cohort from everyone
   * else in the funnel.
   *
   * COHORT RULE. This used to fire for new users only, because only a signup
   * was ever routed here. Every login is now, unconditionally since
   * SCRUM-207 removed the switch that could route logins elsewhere, so the
   * event on its own no
   * longer answers "how many NEW users landed on the Agent" — the
   * `landed_from` property does: `"signup"` for a post-signup landing,
   * `"login"` for a returning user's. Break the event out by that property
   * rather than reading the raw count, and read rows carrying no
   * `landed_from` at all (emitted before the property existed) as `"signup"`,
   * since that was the only case that could fire then.
   *
   * The event NAME deliberately did not change: it is the join key for
   * everything already built on this event, and renaming would silently end
   * those series rather than break them. Only the constant's key was renamed,
   * with the switch it was named after. */
  AGENT_LANDING_SHOWN: "agent_default_view_shown",
  PLAYGROUND_MESSAGE_SENT: "playground_message_sent",
  PLAYGROUND_CAP_HIT: "playground_cap_hit",
  /** One run's token ceiling (SCRUM-84). Distinct from PLAYGROUND_CAP_HIT,
   * which is the per-period RUN allowance refusing a new run. Carries a
   * `reason` (SCRUM-251): `soft` when the run crossed the closing line and
   * its next step was told to close, `hard` when the ceiling refused the
   * next call; plus the weighted totals before and after the crossing step. */
  PLAYGROUND_RUN_CEILING_HIT: "playground_run_ceiling_hit",
  /** One run ended (SCRUM-255): `reason` is completed, soft_ceiling,
   * hard_ceiling, step_budget, stopped_by_user or failed; `viewer_left`
   * says whether the browser had gone before the end (a disconnect does not
   * end a run); plus steps, the weighted totals before and after the last
   * step, and the thinking total. Emitted once per run, from the chat route. */
  PLAYGROUND_RUN_ENDED: "playground_run_ended",
  PLAYGROUND_CONFIRM: "playground_confirm",
  /** The agent's tools refused a call that asks for approval. Carries
   * `tool`, the name the tool is listed under, and `reason`, the rule that
   * refused the call: `not_approved` when the request holds no approval for
   * it, and `already_dispatched` when the request approves it and the call
   * was dispatched before. Nothing of the call. Count the two reasons
   * apart: they are different rules. An ordinary conversation never
   * produces one: a write waits on its card and runs after the user's yes. */
  PLAYGROUND_CALL_UNAPPROVED: "playground_call_unapproved",
  /** On a leg that is not a skill run's, the agent's tools held back a step
   * a skill run never takes, because nothing on record says the run being
   * resumed is an ordinary conversation. The person may have approved its
   * card, so it is not the event above. Carries `tool`, the name the tool is
   * listed under, and nothing of the call. */
  PLAYGROUND_CALL_HELD: "playground_call_held",
  PLAYGROUND_FEEDBACK: "playground_feedback",
  /** The agent offered a connection: its in-thread connect ask reached a
   * decision point (SCRUM-112). NOT an impression of any control, despite the
   * name, which stays because renaming would end the series (SCRUM-198). It
   * fires only when a user has messaged the agent AND the agent chose to call
   * `request_connection`; a user who never messages fires nothing here.
   *
   * EMITTED SERVER-SIDE at the moment the `request_connection` tool places
   * (or fails to place) the card into the stream, for the same reason
   * `agent_run` moved server-side: the stored part re-renders on every
   * thread revisit, so a client-side "shown" would count reopenings and
   * inflate the denominator, while placement happens exactly once per ask.
   * `outcome` says which branch ran, one event rather than three:
   * `"shown"` (card written to the stream and the stored message),
   * `"already_connected"` (the agent asked redundantly, no card),
   * `"no_writer"` (the agent asked but the runtime could not place the card;
   * this is the silent-failure branch that has shipped before).
   * Also carries `service`, `first_agent_run` and `agent_runs_this_period`,
   * so the ask can be split by whether it was the account's first run.
   * Behaviour only: no request text, no user content. */
  CONNECT_CARD_SHOWN: "connect_card_shown",
  /** A click on a connect control (SCRUM-112). Client-side because the click
   * is a client fact. `source` says which affordance: `"thread"` for the
   * card the agent placed mid-conversation, `"empty_state"` for the standing
   * control an unconnected user sees before any message.
   *
   * The funnels, one per affordance, never across them (SCRUM-198):
   * - standing control: connect_control_impression → connect_card_clicked,
   *   both with `source: "empty_state"`, read per `service`;
   * - in-thread card: connect_card_shown with `outcome: "shown"` →
   *   connect_card_clicked with `source: "thread"`.
   * connect_card_shown is not the denominator of the empty-state clicks, so
   * clicks exceeding it is expected. connect_card_clicked → account_connected
   * is OAuth drop-off for either. */
  CONNECT_CARD_CLICKED: "connect_card_clicked",
  /** The standing connect control was shown to a user known to have nothing
   * connected (SCRUM-198): one event per offered service, `{ service,
   * source: "empty_state" }`, the same shape as connect_card_clicked, so the
   * click rate is clicked over this per service. Fired when the control
   * renders in the empty state, once per page view; never while the
   * connection lookup is still open, since that user may be connected. */
  CONNECT_CONTROL_IMPRESSION: "connect_control_impression",
  /** The empty state showed a connected user the generator's suggestions
   * (SCRUM-321): `context` (`first_run`, `post_connect` or `dashboard`) and
   * `shape_ids` in order. Shape ids only: the text of the lowest slot can
   * name the user's file, so it never goes into an event. */
  AGENT_SUGGESTION_SHOWN: "agent_suggestion_shown",
  /** A suggestion was picked (SCRUM-321): `context`, `shape_id` and
   * `position` (0-based). Never the prompt text. */
  AGENT_SUGGESTION_CLICKED: "agent_suggestion_clicked",
  /** One hit on a `/r/<slug>` share link (SCRUM-152), counted server-side at
   * the redirect so it is independent of whether the landing page's script
   * ran. `slug`, `known` and `campaign` only — no request data. `known:false`
   * is the count of typos in comments we cannot edit; the landing itself is
   * measured by the utm tags the redirect attaches, not by this event. */
  SHARE_LINK_HIT: "share_link_hit",
  /** Teams. Each is sent under the person who acted and carries no address,
   * no team name, and nobody else's id. `team_created`: `emailed`.
   * `team_invite_sent`: `role`, `emailed`. `team_joined`: `role`.
   * `team_member_removed`: `left`, true when the person left by choice. */
  TEAM_CREATED: "team_created",
  TEAM_INVITE_SENT: "team_invite_sent",
  TEAM_JOINED: "team_joined",
  TEAM_MEMBER_REMOVED: "team_member_removed",
  WIZARD_CLIENT_SELECTED: "wizard_client_selected",
  WIZARD_STEP_COMPLETED: "wizard_step_completed",
} as const;

type ConnectorEntry = (typeof CONNECTOR_REGISTRY)[number];

/** The connector ids by their analytics key, from the connector registry. */
export const PROVIDERS = Object.fromEntries(CONNECTOR_REGISTRY.map((c) => [c.providerKey, c.id])) as {
  readonly [C in ConnectorEntry as C["providerKey"]]: C["id"];
};

export type ProviderId = (typeof PROVIDERS)[keyof typeof PROVIDERS];
