import type { GwsApiError } from "../google-api/errors.js";

/** The ending of every worded Google refusal: Google's status, its reason
 * when it gave one, and the error text, in parentheses (SCRUM-493, SCRUM-536). */
export function googleTail(err: GwsApiError): string {
  return `(Google: ${err.status}${err.reason ? ` ${err.reason}` : ""}, ${err.message})`;
}
