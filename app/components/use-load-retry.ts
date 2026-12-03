import { useEffect, useRef, useState } from "react";
import { isRouteErrorResponse, useRevalidator } from "react-router";

/** Attempts reload the data first; after this many a full page load also recovers a failed route module. */
const RELOAD_AFTER = 6;

// The messages of a `fetch` that failed before an answer, or of a body that broke off: Chromium, Firefox, Safari.
// `ERR_NETWORK_CHANGED` after the computer sleeps or changes Wi-Fi is one of them.
const NETWORK_FAILURE =
  /^(?:Failed to fetch|NetworkError when attempting to fetch resource|Load failed|network error|Error in input stream)/;

/**
 * The browser could not reach the server: the error, or an error that it wraps. React Router throws the `TypeError`
 * of a failed data request as is, and wraps one that broke off the body in "Unable to decode turbo-stream response".
 */
export function isNetworkError(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current instanceof Error && depth < 4; depth += 1) {
    if (current instanceof TypeError && NETWORK_FAILURE.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}

/**
 * The data request got an answer that says the server is not available for a moment: 502, 503 or 504. The platform
 * sends them during a deploy or a short failure, so a later request can work.
 */
export function isUnavailableResponse(error: unknown): boolean {
  return isRouteErrorResponse(error) && [502, 503, 504].includes(error.status);
}

/**
 * Loads the data of the page again while an error boundary shows, until a load works and the route renders again.
 * The waits double from 5 to 60 seconds, with jitter. After RELOAD_AFTER failed loads it reloads the page, which also
 * loads a build that was deployed while the tab was open.
 */
export function useLoadRetry(enabled: boolean): void {
  const { revalidate } = useRevalidator();
  const retry = useRef<() => Promise<void>>(revalidate);
  useEffect(() => {
    retry.current = revalidate;
  }, [revalidate]);
  const attempts = useRef<number>(0);
  /** Counts finished attempts: one that fails and leaves the boundary up schedules the next. */
  const [settled, setSettled] = useState<number>(0);
  useEffect(() => {
    if (!enabled) return undefined;
    attempts.current += 1;
    const attempt: number = attempts.current;
    const jitter: number = crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
    const delay: number = Math.min(60_000, 5000 * 2 ** (Math.min(attempt, 8) - 1)) * (0.5 + jitter * 0.5);
    function finishAttempt(): void {
      setSettled((value: number) => value + 1);
    }
    const timer = setTimeout(() => {
      if (attempt > RELOAD_AFTER) globalThis.location.reload();
      else retry.current().then(finishAttempt, finishAttempt);
    }, delay);
    return (): void => clearTimeout(timer);
  }, [settled, enabled]);
}
