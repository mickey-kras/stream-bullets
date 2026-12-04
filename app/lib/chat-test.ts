import type { ActivityEvent, ActivityPlatform } from "./activity";
import { alertFace, type AlertFace } from "./alert-feed";
import {
  ALERT_SHOW_MS,
  DEFAULT_RULES,
  TEST_ALERTS,
  alertFor,
  alertShownOn,
  testSupport,
  type PendingAlert,
} from "./alerts";
import { SAMPLE_CHAT } from "./chat-feed";
import type { GoalProgress } from "./goals";
import type { GoalLayer } from "./overlay-layers";

/**
 * The test (issue #663): a dry run of the layers in OBS. The owner starts it in Streamer tools. The server keeps
 * only its end time; each overlay page makes the sample data itself, from the time that the test runs. Nothing goes
 * to a provider. The names say "chat" because the test started with the chat layer.
 */

/** How long a test runs. The characters test (#664) runs for the same time. */
export const CHAT_TEST_MS = 60_000;

/** The timeout of the sample timeout event. */
const SAMPLE_TIMEOUT_MS = 600_000;

const deleted = SAMPLE_CHAT[3];
const timedOut = SAMPLE_CHAT[8];

/**
 * What a test plays, one event at a time, on a loop: chat from all three platforms, a deleted message and a timeout.
 * The player sets the times when it sends an event. The `until` of the ban is the length of the timeout.
 */
export const CHAT_TEST_SCRIPT: readonly ActivityEvent[] = [
  ...SAMPLE_CHAT.slice(0, 4),
  { kind: "delete", platform: deleted.platform, messageId: deleted.messageId, receivedAt: 0 },
  ...SAMPLE_CHAT.slice(4),
  { kind: "ban", platform: timedOut.platform, userId: timedOut.user.id, until: SAMPLE_TIMEOUT_MS, receivedAt: 0 },
];

/** What a test plays on an output that shows `platform` only. Null: the whole script. */
export function chatTestScript(platform: ActivityPlatform | null): readonly ActivityEvent[] {
  if (platform === null) return CHAT_TEST_SCRIPT;
  return CHAT_TEST_SCRIPT.filter((event: ActivityEvent): boolean => event.platform === platform);
}

/** The time from one test alert to the next: the time of the banner, then a short time with no banner. */
export const TEST_ALERT_STEP_MS = ALERT_SHOW_MS + 1_500;

/**
 * The sample alert of step `step` of a test (one step is TEST_ALERT_STEP_MS), or null on an output that shows only
 * `platform` and not this alert. The steps go through the test alerts in their sequence. No server made the alert.
 */
export function testAlert(step: number, platform: ActivityPlatform | null): AlertFace | null {
  const test = TEST_ALERTS[step % TEST_ALERTS.length];
  const pending: PendingAlert | null = alertFor(testSupport(test, step, 0), DEFAULT_RULES, "test");
  if (!pending || !alertShownOn(pending.view, platform)) return null;
  return alertFace({ ...pending.view, startsAt: 0, endsAt: 0 });
}

/** The time in which the sample count of the goal goes from 0 to the target. Then the bar stays full. */
const TEST_GOAL_MS = 45_000;

/** The sample count of the goal `elapsed` milliseconds into a test: it goes up to the target. */
export function testGoal(goal: Pick<GoalLayer, "counts" | "target">, elapsed: number): GoalProgress {
  const part: number = Math.min(1, Math.max(0, elapsed) / TEST_GOAL_MS);
  return { counts: goal.counts, value: Math.round(goal.target * part), startedAt: 0 };
}

/** Milliseconds left in a test that ends at `until` (server time), at server time `now`. Zero when it is off. */
export function chatTestLeft(until: number, now: number): number {
  return Math.max(0, Math.min(until - now, CHAT_TEST_MS));
}
