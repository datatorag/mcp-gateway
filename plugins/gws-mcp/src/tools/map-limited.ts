/**
 * `items` mapped through `fn` with at most `limit` calls running at once,
 * answered in the order of `items`. Used where one answer costs one Google
 * call per result (a Gmail search reads each message it lists), so a large
 * page does not send every request in one burst against a per-user rate.
 * The first rejection rejects the whole, as `Promise.all` does; calls already
 * running finish, and no new one starts.
 */
export async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i]);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
