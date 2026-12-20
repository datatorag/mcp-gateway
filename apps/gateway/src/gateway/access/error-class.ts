/** An error's class name, when it is a plain identifier, for a line that
 * must never carry the error's text: never its message, input, cause or
 * stack, any of which can quote a credential or a statement. */
export function errorClass(e: unknown): string {
  return e instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(e.name) ? e.name : "unknown";
}
