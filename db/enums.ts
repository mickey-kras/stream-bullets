// Share enum values across schema CHECKs, validation, and API types.
// After changes, run `pnpm db:generate` and review the migration; SQLite cannot alter CHECKs in place.

export const LOCALES = ["en", "es", "pt-BR", "de", "pl", "uk", "ru", "ja", "zh-CN", "fr", "hi"] as const;

// Presets 0-17; no preset or upload uses the default.
export const AVATAR_PRESET_COUNT = 18;
export const DEFAULT_AVATAR_PRESET = 14;

export const STREAMER_STATUSES = ["active", "frozen", "suspended"] as const;

// Ideas board status on the official page.
// Grouped notifications: new topics and new polls on a page, new comments on an entry, and a closed poll.
export const NOTIFICATION_GROUP_KINDS = ["topic", "poll", "comment", "poll_closed"] as const;

export const ENTRY_STATUSES = ["review", "planned", "progress", "shipped", "declined"] as const;

export const MODERATION_TARGETS = ["streamer", "report", "entry", "passkey", "admin_session", "user"] as const;

// Where a page block came from (docs/moderation.md): a menu on the page, or the admin report queue.
export const PAGE_BLOCK_SOURCES = ["page", "report"] as const;

export const STREAM_PLATFORMS = ["twitch", "youtube", "kick", "tiktok", "other"] as const;
export const STREAM_EVENT_STATUSES = ["scheduled", "live", "ended", "cancelled"] as const;

// Who started a time range of a reply on stream: the overlay on a live stream, or the page owner on the page.
export const ANSWER_RANGE_SOURCES = ["auto", "manual"] as const;
// What ended a range: the next comment, another topic, the overlay item off, the end of the stream, the page
// owner, the removal of the comment or the topic, or a stream that the server lost.
export const ANSWER_RANGE_ENDS = ["next", "topic", "off", "stream", "manual", "removed", "lost"] as const;

export const CARD_ICONS = [
  "chat",
  "poll",
  "calendar",
  "discord",
  "heart",
  "gift",
  "star",
  "link",
  "mic",
  "gamepad",
  "palette",
  "megaphone",
] as const;
export const CARD_TABS = ["topics", "polls", "schedule", "about", "community"] as const;
export const MAX_COMMUNITY_CARDS = 8;

export const SUPPORT_LINK_KINDS = [
  "kofi",
  "patreon",
  "bmac",
  "paypal",
  "streamlabs",
  "streamelements",
  "twitch",
  "youtube",
  "other",
] as const;
export const MAX_SUPPORT_LINKS = 4;

export const OVERLAY_SOURCES = ["auto", "poll", "topic", "next", "message", "card", "support", "hidden"] as const;
export const OVERLAY_POSITIONS = ["lower", "top", "corner", "center"] as const;
export const OVERLAY_SIZES = ["s", "m", "l"] as const;
export const OVERLAY_MESSAGE_STYLES = ["info", "hype"] as const;

/** Streaming platforms a page can connect for its activity feed (docs/channel-connections.md). */
export const CHANNEL_PLATFORMS = ["twitch", "youtube", "kick", "instagram"] as const;
/** The platforms whose scheduled streams the import reads (docs/schedule-import.md). Instagram has no schedule. */
export const SOURCE_PLATFORMS = ["twitch", "youtube", "kick"] as const;
/** `needs_reauth`: the provider revoked access or the refresh failed; the owner must reconnect. */
export const CHANNEL_STATUSES = ["active", "needs_reauth", "error"] as const;

// Publishing of scheduled streams (docs/schedule-publishing.md): the platforms with a schedule API, the state of
// one stream on one platform, and why a platform does not have its current version.
export const PUBLISH_PLATFORMS = ["twitch", "youtube"] as const;
export const PUBLICATION_STATES = ["published", "cancelled", "failed"] as const;
export const PUBLISH_FAILURES = ["reconnect", "refused", "rejected", "quota", "gone", "failed", "unavailable"] as const;

/** Tip services that send a signed notification for each tip (docs/tip-services.md). */
export const TIP_SERVICES = ["kofi", "bmc"] as const;
/** The kinds of a tip ledger entry. Only Buy Me a Coffee reports a refund. */
export const TIP_ENTRY_KINDS = ["tip", "refund"] as const;

export const MASH_PHASES = ["setup", "countdown", "live", "finished"] as const;

/** The AI check of live chat (docs/chat-bot.md#ai-check): the categories and the decisions of a violation record. */
export const CHAT_VIOLATION_CATEGORIES = ["violence", "sexual", "harassment", "spam"] as const;
export const CHAT_VIOLATION_DECISIONS = ["hidden", "timeout", "released", "banned"] as const;

/**
 * The AI review of posts (docs/moderation.md#ai-review): what a held post is (a new topic, poll, Mash Battle or
 * comment, or a comment edit), and why the check held it: a violation category, or `self_harm` (a care case).
 */
export const HELD_POST_KINDS = ["topic", "poll", "mash", "comment", "edit"] as const;
export const HELD_POST_FLAGS = [...CHAT_VIOLATION_CATEGORIES, "self_harm"] as const;

// SQL `IN (...)` values must be constants, never user input.
export function sqlList(values: readonly (string | number)[]): string {
  return values
    .map((value: string | number): string => (typeof value === "number" ? String(value) : `'${value}'`))
    .join(", ");
}
