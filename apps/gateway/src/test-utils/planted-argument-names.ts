/**
 * Text planted as argument NAMES (SCRUM-520): what a caller could type where
 * a key belongs, which must never be written to a usage row or an analytics
 * event as text, only counted. Built at run time, from a fixed seed, so the
 * repository never holds a string in a real credential's shape.
 */

function seededAlnum(n: number, seed: number): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) % 2147483648;
    s += chars[x % chars.length];
  }
  return s;
}

export const PLANTED_ARGUMENT_NAMES = {
  email: ["planted", "person"].join(".") + "@" + "example.com",
  /** A payment provider's secret key shape: prefix, mode, a long tail. */
  secretKey: ["sk", "live", "51Hx" + seededAlnum(95, 7)].join("_"),
  /** The same key shape with a short tail: two digits and a 22-character
   * mixed-case run, which the digit and part-length rules alone let through. */
  shortSecretKey: ["sk", "live", "51" + "HxYzAbCdEfGhIjKlMnOpQr"].join("_"),
  /** A source host's personal token shape: prefix and 36 characters. */
  hostToken: "ghp" + "_" + seededAlnum(36, 11),
  sentence:
    "This sentence was typed where an argument name belongs and it must never be written down anywhere at all because it is content and not a name so the record keeps only a count of it here ok".padEnd(
      200,
      "."
    ),
} as const;

/** A piece of each planted string long enough to be unmistakable, for
 * "this text is nowhere in the record" assertions. */
export const PLANTED_NEEDLES: string[] = Object.values(PLANTED_ARGUMENT_NAMES).map((s) => s.slice(0, 16));
