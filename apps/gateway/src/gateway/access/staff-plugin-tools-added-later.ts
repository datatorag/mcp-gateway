/**
 * The plugin tools that did not exist when the access view shipped and are
 * served to staff only, by name.
 *
 * The rules before the access view (`before-access-view.ts`) know no plugin
 * tool as staff only. A plugin tool added since and restricted to staff is a
 * name they do not know, so they list it for everyone while today's code
 * lists it for staff, and the zero-diff command reports every user who is
 * not staff as differing over a tool that no one at plain `/mcp` ever had.
 * A name here is read by those rules as staff only, for the listing and for
 * the call gate.
 *
 * With the name here both sides must still agree that the tool is for staff
 * only: a user who is not staff being listed it or allowed to call it is a
 * difference, and so is a staff user losing it. So a name here only ever
 * expects a tool to be kept from the users who are not staff. It approves
 * nothing being handed to anyone.
 *
 * Names only, and three rules (`staffPluginToolProblems`), held by
 * `staff-plugin-tools-added-later.test.ts`:
 *
 * - every name is a tool in the registry snapshot, so a misspelled name, or
 *   one whose tool is gone, fails;
 * - every name is restricted to staff, and to staff alone, in the restricted
 *   plugin tool table (`RESTRICTED_PLUGIN_TOOLS`). The before rules also
 *   refuse to load with a name that is not, so the zero-diff command gives
 *   no verdict for a tool named here and served to everyone;
 * - no name is a tool the answers captured from the code before the access
 *   view hold (`fixtures/parity-captured.json`), so a tool that users had
 *   then can never be named here. The before rules refuse to load with such
 *   a name too, whatever the table says of it, so the zero-diff command
 *   gives no verdict for a tool taken from the users who had it.
 *
 * A restricted plugin tool that is not named here is still a difference the
 * zero-diff command reports. A tool is released to everyone by taking its
 * line out of the restricted plugin tool table and its name out of this list
 * in one change: either alone fails.
 *
 * This module imports nothing and never throws, so a module the gateway
 * serves from may read the names. The public status page does
 * (`lib/status/read-model.ts`): a case that covers a tool named here is not
 * shown there.
 *
 * The list is empty while the table restricts no plugin tool to staff
 * alone.
 */
export const STAFF_PLUGIN_TOOLS_ADDED_LATER: readonly string[] = [];

/** A declaration as the restricted plugin tool table holds one. */
type Declared = { readonly visibility?: string; readonly entitledTo?: readonly string[] } | undefined;

/** Whether a declaration restricts its tool to staff and to nobody else. */
export function declaredStaffOnly(declared: Declared): boolean {
  return declared?.visibility === "restricted" && declared.entitledTo?.length === 1 && declared.entitledTo[0] === "staff";
}

/**
 * What is wrong with a list of staff plugin tools added later, one line
 * each, or nothing. `declarationOf` is the restricted plugin tool table's
 * lookup, `snapshot` the registry snapshot's names, and `captured` every
 * tool name the captured file holds.
 */
export function staffPluginToolProblems(
  later: readonly string[],
  declarationOf: (name: string) => Declared,
  snapshot: readonly string[],
  captured: ReadonlySet<string>
): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const name of later) {
    if (typeof name !== "string") {
      problems.push("an entry is not a tool name");
      continue;
    }
    if (seen.has(name)) {
      problems.push(`${name} is listed twice`);
      continue;
    }
    seen.add(name);
    if (!snapshot.includes(name)) problems.push(`${name} is not a tool in the registry snapshot`);
    if (!declaredStaffOnly(declarationOf(name))) problems.push(`${name} is not restricted to staff alone in the restricted plugin tool table`);
    if (captured.has(name)) problems.push(`${name} is in the captured file, so it is a tool users had and cannot be named staff only here`);
  }
  return problems;
}
