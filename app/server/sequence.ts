/**
 * The results of `task` for each item, one after the other: a task starts only when the caller asks for its result,
 * after it took the one before. For work that must not overlap (each step reads what the one before wrote, or a
 * refusal ends the run), and for a capped run that the caller ends with `break`: no task starts after it. A failed
 * task throws from the loop of the caller; no later task starts.
 */
export async function* inTurn<T, R>(
  items: Iterable<T>,
  task: (item: T) => Promise<R>,
): AsyncGenerator<Awaited<R>, void, undefined> {
  // In an async generator, `yield` waits for the task, so the next one starts only when the caller asks for it.
  for (const item of items) yield task(item);
}

/** Wait `ms` milliseconds. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The results of `count` reads, `intervalMs` apart: the next read starts one interval after the caller took the
 * result of the one before. The caller ends the polls early with `break` or `return`.
 */
export async function* polls<R>(
  count: number,
  intervalMs: number,
  read: () => Promise<R>,
): AsyncGenerator<Awaited<R>, void, undefined> {
  if (count <= 0) return;
  yield read();
  await sleep(intervalMs);
  yield* polls(count - 1, intervalMs, read);
}
