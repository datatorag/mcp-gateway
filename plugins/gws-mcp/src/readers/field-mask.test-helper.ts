/* Google's partial-response `fields` mask, applied to a fixture, so a stub
 * answers a masked read with only what the mask names. What is left out is
 * then missing from the test's answer as it would be from Google's, and a
 * reader that needs a field its mask forgot fails.
 *
 * The behavior was read from live documents.get calls: a name with no
 * parentheses returns its whole value, an object that is there and has none
 * of the named fields comes back as `{}`, and an absent field stays absent. */

type Mask = Map<string, Mask | null>;

function parse(mask: string): Mask {
  let at = 0;
  const list = (): Mask => {
    const out: Mask = new Map();
    for (;;) {
      const name = /^[A-Za-z]+/.exec(mask.slice(at))?.[0];
      if (!name) throw new Error(`field mask: a name was expected at ${at} of ${JSON.stringify(mask)}`);
      at += name.length;
      if (mask[at] === "(") {
        at++;
        out.set(name, list());
        if (mask[at] !== ")") throw new Error(`field mask: unclosed "(" at ${at}`);
        at++;
      } else {
        out.set(name, null);
      }
      if (mask[at] !== ",") return out;
      at++;
    }
  };
  const parsed = list();
  if (at !== mask.length) throw new Error(`field mask: unexpected ${JSON.stringify(mask[at])} at ${at}`);
  return parsed;
}

function pick(value: unknown, mask: Mask | null): unknown {
  if (mask === null || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => pick(v, mask));
  const from = value as Record<string, unknown>;
  return Object.fromEntries([...mask].filter(([k]) => from[k] !== undefined).map(([k, sub]) => [k, pick(from[k], sub)]));
}

/** `body` as Google answers it to this request: whole with no mask. */
export function masked(url: URL, body: unknown): unknown {
  const fields = url.searchParams.get("fields");
  return fields === null ? body : pick(body, parse(fields));
}
