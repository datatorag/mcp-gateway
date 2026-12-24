/** A page size as a caller gave it, kept to a whole number the API takes:
 * `fallback` when none was given (or 0, or not a number), 1 at the least,
 * `max` at the most. */
export const pageSize = (given: unknown, fallback: number, max: number): number =>
  Math.min(Math.max(1, Math.floor(Number(given) || fallback)), max);
