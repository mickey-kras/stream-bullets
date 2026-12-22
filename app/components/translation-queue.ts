import { ApiError, postJson } from "./api";

// A page with many items asks for a small number of translations at one time.
const LANES = 3;
// The times to wait before each new attempt. 409: a different request translates the item now, for example the one
// that starts after a post. It holds the item for 60 seconds at most, and the attempts continue after that time.
// 429: the account is at its limit for one minute.
const RETRY_MS: Readonly<Record<number, readonly number[]>> = {
  409: [4000, 4000, 8000, 12_000, 16_000, 20_000],
  429: [20_000, 20_000, 20_000],
};
// The deployment has no translation, or the daily limit is reached. The page stops its requests for this time.
const OFF_MS = 300_000;
let active: number = 0;
const waiting: (() => void)[] = [];
let offUntil: number = 0;

export function translationOff(): boolean {
  return Date.now() < offUntil;
}

/** The item left the page before its request started. A later visit can ask again. */
export class TranslationStopped extends Error {}

function wait(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

// Waits for a free lane, then sends one attempt. The lane is free again when the answer comes.
async function attempt<T>(url: string, body: unknown, stopped: () => boolean): Promise<T> {
  if (active >= LANES) await new Promise<void>((resolve) => waiting.push(resolve));
  else active += 1;
  try {
    if (stopped()) throw new TranslationStopped();
    if (translationOff()) throw new Error("Translation is not available.");
    return await postJson<T>(url, body);
  } catch (error) {
    if (error instanceof ApiError && error.status === 503) offUntil = Date.now() + OFF_MS;
    throw error;
  } finally {
    // The next request takes this lane.
    const next: (() => void) | undefined = waiting.shift();
    if (next) next();
    else active -= 1;
  }
}

/**
 * Asks the server for one translation. Each attempt waits for a free lane. `stopped` tells that the item left the
 * page: an attempt that did not start is then not sent. A transient refusal gets a small number of retries, and an
 * item that waits for its retry does not hold a lane.
 */
export async function requestTranslation<T>(
  url: string,
  body: unknown,
  stopped: () => boolean = () => false,
  retry: number = 0,
): Promise<T> {
  let delay: number | undefined;
  try {
    return await attempt<T>(url, body, stopped);
  } catch (error) {
    delay = error instanceof ApiError ? RETRY_MS[error.status]?.[retry] : undefined;
    if (delay === undefined) throw error;
  }
  await wait(delay);
  return requestTranslation<T>(url, body, stopped, retry + 1);
}
