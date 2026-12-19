import { useSyncExternalStore } from "react";
import type { OverlayComment, OverlayData } from "../types";

type Topic = OverlayData["topics"][number];

/** Where this browser keeps "Show answered" of the topic layer. */
const KEY = "sb.studio.showAnswered";
// The setting for when storage is blocked, and for each control of the page at once.
let inMemory: boolean | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

function stored(): boolean {
  if (inMemory !== null) return inMemory;
  try {
    return globalThis.localStorage?.getItem(KEY) === "1";
  } catch {
    // Storage is blocked: answered topics and comments stay hidden.
    return false;
  }
}

export function setShowAnswered(show: boolean): void {
  inMemory = show;
  try {
    globalThis.localStorage?.setItem(KEY, show ? "1" : "0");
  } catch {
    // Storage is blocked: the setting holds until the page closes.
  }
  for (const listener of listeners) listener();
}

/** "Show answered", kept in this browser. Off on the server and at the start, then as stored. */
export function useShowAnswered(): boolean {
  return useSyncExternalStore(subscribe, stored, (): boolean => false);
}

/** A topic with comments that all have an answer. A topic without comments has nothing answered. */
export function topicAnswered(topic: Topic): boolean {
  const onStream = topic.onStream;
  return onStream !== undefined && onStream.total > 0 && onStream.answered === onStream.total;
}

/** The topics to pick from: without the answered ones, unless `show`. The topic `keep` always stays. */
export function pickableTopics(topics: readonly Topic[], show: boolean, keep: string | null): Topic[] {
  return show ? [...topics] : topics.filter((topic: Topic): boolean => topic.id === keep || !topicAnswered(topic));
}

/** A comment that the arrows of the card stop at: one without an answer, or any comment with `show`. */
function steppable(comment: OverlayComment | undefined, show: boolean): boolean {
  return comment !== undefined && (show || comment.answered !== true);
}

/**
 * Where the left arrow goes from the comment at `at`: the nearest comment before it that the arrows stop at, else
 * -1, the topic.
 */
export function previousStep(comments: readonly OverlayComment[], at: number, show: boolean): number {
  let index: number = at - 1;
  while (index >= 0 && !steppable(comments[index], show)) index -= 1;
  return Math.max(-1, index);
}

/**
 * Where the right arrow goes from `at` (-1: the topic): the nearest comment after it that the arrows stop at. Null
 * when there is none.
 */
export function nextStep(comments: readonly OverlayComment[], at: number, show: boolean): number | null {
  const found: number = comments.findIndex(
    (comment: OverlayComment, index: number): boolean => index > at && steppable(comment, show),
  );
  return found < 0 ? null : found;
}

/** The topic has comments, each has an answer, and the arrows skip them. */
export function allAnswered(comments: Readonly<{ total: number; answered: number }>, show: boolean): boolean {
  return !show && comments.total > 0 && comments.answered === comments.total;
}
