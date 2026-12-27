import type { NotificationSwitches } from "../types";

// The columns of one switch for each kind of notification, in the order of `switches` and `switchValues`.
export const SWITCH_COLUMNS = ["replies", "mentions", "topics", "polls", "comments", "poll_closed"] as const;
export type SwitchRow = Record<(typeof SWITCH_COLUMNS)[number], number>;

export function switches(values: readonly number[]): NotificationSwitches {
  const [replies, mentions, topics, polls, comments, pollClosed] = values.map((value: number): boolean => value === 1);
  return { replies, mentions, topics, polls, comments, pollClosed };
}

export function switchValues(value: NotificationSwitches): number[] {
  return [value.replies, value.mentions, value.topics, value.polls, value.comments, value.pollClosed].map(
    (on: boolean): number => (on ? 1 : 0),
  );
}
