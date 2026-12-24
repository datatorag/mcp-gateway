/** How long a sign-in or a connect waits for one call to a provider. A person
 * is looking at a blank page meanwhile, and the request is held open. */
const PROVIDER_TIMEOUT_MS = 10_000;

/** The `signal` for one such call. It covers the answer's body too, and the
 * call throws when it fires. */
export const providerDeadline = (): AbortSignal => AbortSignal.timeout(PROVIDER_TIMEOUT_MS);

/** One JSON answer from a provider, read to its end under one deadline, or
 * null for a refusal. Two of these can run side by side: the slower one
 * cannot run out the time of the other's unread body. */
export async function readProviderJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await fetch(url, { headers, signal: providerDeadline() });
  return res.ok ? res.json() : null;
}
