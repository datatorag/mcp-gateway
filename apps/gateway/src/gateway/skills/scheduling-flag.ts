/**
 * Whether scheduling (SCRUM-225) is on, in the UI and on the server.
 *
 * Off per SCRUM-239: the feature shipped before it was designed. While it is
 * off, every user-facing affordance is hidden (the Schedule control on a card,
 * the Schedules section, the "schedule it" copy), the schedule routes answer
 * 404, and the per-minute tick returns before it reads or runs anything, so a
 * stored schedule does not run. The tables and the code behind them stay as
 * built and tested.
 *
 * Turning it on is this one line. Nothing else changes.
 *
 * The wording of the schedule emails (the pause email and the run summary,
 * in `src/gateway/skills/notify.ts`) and of the paused labels has not been
 * approved: review it before this is turned on.
 *
 * Those emails link to the person's own thread, and the email provider routes
 * every link in an HTML part through its click tracking. Before this is turned
 * on, send them as text only, as the team invitation is
 * (`organizations/invite-email.ts`), and check first how the provider renders
 * markup in a text email: these carry what a model wrote.
 */
export const SCHEDULING_UI: boolean = false;
