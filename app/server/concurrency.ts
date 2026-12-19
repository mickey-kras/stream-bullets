/**
 * Runs `task` for each item with at most `limit` tasks at once and resolves with the results in item order. A Worker
 * has 6 simultaneous connections, so a fan-out over a list of rows or keys stays bounded. Like `Promise.all`, it
 * rejects with the first failure; after a failure no further task starts, and the tasks that run already finish.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  // Each lane takes the next item when its task settles, until the items run out.
  const lane = async (): Promise<void> => {
    const index = next;
    if (failed || index >= items.length) return;
    next += 1;
    try {
      results[index] = await task(items[index], index);
    } catch (error: unknown) {
      failed = true;
      throw error;
    }
    return lane();
  };
  const lanes = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: lanes }, lane));
  return results;
}

/**
 * Each page of an R2 listing, in order: a page is read only after the caller took the previous one, because its
 * request needs that page's cursor.
 */
export async function* r2Pages(
  bucket: R2Bucket,
  options: Omit<R2ListOptions, "cursor">,
  cursor?: string,
): AsyncGenerator<R2Objects, void, undefined> {
  const page: R2Objects = await bucket.list({ ...options, cursor });
  yield page;
  if (page.truncated) yield* r2Pages(bucket, options, page.cursor);
}
