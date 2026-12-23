/**
 * The built-ins that did not exist when the access view shipped, by name, in
 * two lists: those restricted to staff, and those for everyone. The
 * registries of the rules before the access view
 * (`before-access-view-shapes.ts`) read them. This is the one exception
 * there to "written out, not derived from today's declarations": the names
 * are still written out, here. A name is added in the change that adds its
 * built-in.
 *
 * `STAFF_BUILTINS_ADDED_LATER`. The before rules know a built-in as staff
 * only by its name. A built-in added since is a name they do not know, so
 * they list it for everyone while today's code lists it for staff, and the
 * zero-diff command reports every user who is not staff as differing over a
 * tool that no one at plain `/mcp` ever had. A name here is read as
 * `audience: "admin"`, the declaration a built-in for staff only had then.
 * With the name here both sides must still agree that the built-in is for
 * staff only: a user who is not staff being listed it or allowed to call it
 * is a difference, and so is a staff user losing it
 * (`zero-diff.later-builtins.db.test.ts` plants each).
 *
 * `PUBLIC_BUILTINS_ADDED_LATER`. What a name on the staff list would hide is
 * a built-in that everyone was served becoming staff only. So the built-ins
 * for everyone are written out too: the eleven of that code in
 * `MAIN_PUBLIC_BUILTINS`, and every one added since, here. A name on the
 * staff list that is on either public list stops the shapes module from
 * loading, and the zero-diff command with it. A test holds every built-in
 * served to everyone at plain `/mcp` today to one of the two public lists
 * (`before-access-view-later-builtins.test.ts`), so adding one fails that
 * test until its line is here.
 *
 * A built-in does not move from a public list to the staff list. Restricting
 * a built-in that everyone has is a change at plain `/mcp`; with its name
 * left on its public list the zero-diff command reports it. Taking the name
 * off a public list in the same change is an edit to these lists that only
 * review holds.
 *
 * Both are empty: no built-in has been added since.
 */
export const STAFF_BUILTINS_ADDED_LATER: readonly string[] = [];

export const PUBLIC_BUILTINS_ADDED_LATER: readonly string[] = [];
