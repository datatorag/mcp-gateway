/**
 * The `gws_run` methods that only read, lowercased.
 *
 * `gws_run` sends one request to the Google API method it is given, so its
 * name says nothing about what a call does; the method does. A method named
 * here fetches and changes nothing. A method not named here is not known to
 * read, and every caller treats it as a write.
 *
 * Two callers decide from this list: the test runner's send guard, and the
 * rule for which skill-run calls need a person (`outward-targets.ts`). It is
 * one list so the two cannot disagree about what a read is.
 */
export const GWS_RUN_READ_METHODS: ReadonlySet<string> = new Set([
  "get",
  "list",
  "search",
  "query",
  "export",
  "batchget",
  "aboutget",
  "getprofile",
]);
