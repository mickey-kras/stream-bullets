import { useCallback, useSyncExternalStore } from "react";
import { CHAT_TEST_MS, chatTestLeft } from "../../lib/chat-test";

/**
 * The step of a test that ends at `until` (server time), or null while no test runs. A step is `stepMs` long, and
 * the first step is 0. `serverOffset` is server time minus local time. A local timer goes to the next step and ends
 * the test at its end time, also without a new server message. Null on the server and during hydration, so the page
 * hydrates without a mismatch.
 */
export function useTestStep(until: number, serverOffset: number, stepMs: number): number | null {
  const left = useCallback((): number => chatTestLeft(until, Date.now() + serverOffset), [until, serverOffset]);
  const step = useCallback((): number | null => {
    const ms: number = left();
    return ms > 0 ? Math.floor((CHAT_TEST_MS - ms) / stepMs) : null;
  }, [left, stepMs]);
  const subscribe = useCallback(
    (onChange: () => void): (() => void) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      // A timer can fire a little early: the next wait is then short, and the step is read again.
      const wait = (): void => {
        const ms: number = left();
        if (ms > 0)
          timer = setTimeout(
            (): void => {
              onChange();
              wait();
            },
            Math.min(ms, stepMs - ((CHAT_TEST_MS - ms) % stepMs) + 1),
          );
      };
      wait();
      return (): void => clearTimeout(timer);
    },
    [left, stepMs],
  );
  return useSyncExternalStore(subscribe, step, (): null => null);
}

/** Whether a test that ends at `until` (server time) runs now. */
export function useTestOn(until: number, serverOffset: number): boolean {
  return useTestStep(until, serverOffset, CHAT_TEST_MS) !== null;
}
