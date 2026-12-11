import { z } from "zod";
import { HELD_POST_FLAGS, HELD_POST_KINDS } from "../../db/enums";
import type { MessageId } from "../i18n";
import { CARE_FLAG, type AiCheckSettings } from "./chat-ai-check";

/**
 * The AI review of posts (docs/moderation.md#ai-review). The shared safety check (Llama Guard 3) reads each new topic,
 * poll, Mash Battle and comment, and each comment edit, of an account that is not the page owner. A clean post
 * publishes at once. A flagged post is held: only its author ("Awaiting review") and the page owner see it, until the
 * owner approves it, removes it, or blocks the author. A failure or a timeout of the model publishes the post (fail
 * open). Automation never removes, blocks or bans: only the owner acts.
 *
 * Self-harm (Llama Guard S11) is a care case, as in the chat: the post is held, but the owner sees it as "May need
 * support", not as a violation, with no "Block author" action. Nothing counts it against the author.
 */

export type HeldKind = (typeof HELD_POST_KINDS)[number];
export type HeldFlag = (typeof HELD_POST_FLAGS)[number];

/** Each violation category can hold a post. The owner has no setting: every post is checked. */
export const POST_REVIEW_CATEGORIES: AiCheckSettings["categories"] = {
  violence: true,
  sexual: true,
  harassment: true,
  spam: true,
};

/**
 * The longest wait for the model, in milliseconds. The request of the post waits for the answer, so it is short: a
 * later answer is lost and the post publishes.
 */
export const POST_REVIEW_TIMEOUT_MS = 2_500;
/** The longest text that the model reads: a topic has a title of 160 and details of 2000 characters. */
export const POST_REVIEW_TEXT_MAX = 2_400;
/** Held posts that the owner does not act on leave after this time. Nothing publishes them automatically. */
export const HELD_RETENTION_DAYS = 90;
export const HELD_RETENTION_MS = HELD_RETENTION_DAYS * 86_400_000;
/** The most held posts that the queue and the author's list show at one time. */
export const HELD_PAGE_SIZE = 50;

/** True for the care flag: a post that may come from someone who needs support. Not a violation. */
export function isCare(flag: HeldFlag): boolean {
  return flag === CARE_FLAG;
}

/** The plain-language label of each flag in the review queue. */
export const HELD_FLAG_LABELS: Readonly<Record<HeldFlag, MessageId>> = {
  violence: "review.flag.violence",
  sexual: "review.flag.sexual",
  harassment: "review.flag.harassment",
  spam: "review.flag.spam",
  self_harm: "review.flag.care",
};

/** The label of each kind of held post. */
export const HELD_KIND_LABELS: Readonly<Record<HeldKind, MessageId>> = {
  topic: "review.kind.topic",
  poll: "review.kind.poll",
  mash: "review.kind.mash",
  comment: "review.kind.comment",
  edit: "review.kind.edit",
};

/** The text of a post as the review shows it and the model reads it. */
export interface HeldText {
  title: string;
  body: string;
  options: string[];
}

const payloadSchema = z
  .object({
    title: z.string().optional(),
    body: z.string().optional(),
    text: z.string().optional(),
    options: z.array(z.string()).optional(),
  })
  .loose();

/** The text of a held post from its stored input (JSON). */
export function heldText(kind: HeldKind, payload: string): HeldText {
  const value = payloadSchema.parse(JSON.parse(payload));
  if (kind === "comment" || kind === "edit") return { title: "", body: value.text ?? "", options: [] };
  return { title: value.title ?? "", body: value.body ?? "", options: value.options ?? [] };
}

/** The one text that the model reads: the title, the details, and each option on its own line. */
export function reviewText(text: HeldText): string {
  return [text.title, text.body, ...text.options].filter((part: string): boolean => part.trim() !== "").join("\n\n");
}

/**
 * True when the check reads the post: an author who is not the page owner. The owner is the reviewer, so a post of the
 * owner never waits for review.
 */
export function needsReview(authorId: string, ownerId: string | null): boolean {
  return authorId !== ownerId;
}
