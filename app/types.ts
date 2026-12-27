import type { Locale } from "./i18n";
import type { OverlayLayers } from "./lib/overlay-layers";
import type {
  ANSWER_RANGE_SOURCES,
  CARD_ICONS,
  CARD_TABS,
  ENTRY_STATUSES,
  HELD_POST_FLAGS,
  HELD_POST_KINDS,
  MASH_PHASES,
  MODERATION_TARGETS,
  NOTIFICATION_GROUP_KINDS,
  OVERLAY_MESSAGE_STYLES,
  OVERLAY_POSITIONS,
  OVERLAY_SIZES,
  OVERLAY_SOURCES,
  STREAM_EVENT_STATUSES,
  STREAM_PLATFORMS,
  STREAMER_STATUSES,
  SUPPORT_LINK_KINDS,
} from "../db/enums";

// Sign-in dialog provider order.
export type Provider = "google" | "tiktok" | "twitch" | "instagram";

// The API exposes `choice` entries with an `entry_mash` row as `mash`.
export type EntryKind = "topic" | "choice" | "binary" | "mash";
export type SortOrder = "newest" | "top";
export type Reaction = -1 | 0 | 1;

export type StreamerStatus = (typeof STREAMER_STATUSES)[number];
export type EntryStatus = (typeof ENTRY_STATUSES)[number];
export type StreamPlatform = (typeof STREAM_PLATFORMS)[number];
export type AnswerRangeSource = (typeof ANSWER_RANGE_SOURCES)[number];
export type StreamEventStatus = (typeof STREAM_EVENT_STATUSES)[number];
export type CardIcon = (typeof CARD_ICONS)[number];
export type CardTab = (typeof CARD_TABS)[number];
export type SupportLinkKind = (typeof SUPPORT_LINK_KINDS)[number];
export type OverlaySource = (typeof OVERLAY_SOURCES)[number];
export type OverlayPosition = (typeof OVERLAY_POSITIONS)[number];
export type OverlaySize = (typeof OVERLAY_SIZES)[number];
export type OverlayMessageStyle = (typeof OVERLAY_MESSAGE_STYLES)[number];
export type MashPhase = (typeof MASH_PHASES)[number];

// Optional display settings. Missing keys use defaults.
export interface DisplayPrefs {
  cvd?: "default" | "pd" | "tri";
  contrast?: "default" | "high";
  motion?: "system" | "reduce" | "full";
  text?: "100" | "115" | "130";
  underline?: boolean;
  font?: "default" | "readable";
  mashAssist?: "off" | "hold" | "toggle";
  srInterval?: "2" | "5" | "10" | "off";
  shortcuts?: boolean;
}

export interface Viewer {
  id: string;
  name: string;

  avatar: string | null;
  // Preset 0..17 or null. Without an upload or preset, use DEFAULT_AVATAR_PRESET (14).
  avatarPreset: number | null;
  // Null uses the cookie or browser locale.
  locale: Locale | null;
  // Null until preferences are saved.
  displayPrefs: DisplayPrefs | null;
  // Languages that this account reads: their content shows in its original text, without a translation.
  keepOriginal: Locale[];
}

export interface Streamer {
  id: string;
  handle: string;
  name: string;
  about: string;
  // The About text in the language of the reader. Null: no translation is necessary. Absent: not translated yet.
  aboutTranslation?: string | null;
  // Owner's uploaded picture.
  avatar: string | null;
  background: string | null;
  ownerId: string;
  // Logo fallback: `avatar`, `ownerAvatarPreset`, default spaceman.
  logo: string | null;
  // Owner's preset (0..17), used without an upload.
  ownerAvatarPreset: number | null;
  // Official page; pinned first in the directory.
  isOfficial: boolean;
  // Frozen: public, read-only. Suspended: owner and admins only.
  status: StreamerStatus;
  // Owner and admins only; null for other viewers.
  statusReason: string | null;
  // Last freeze or suspension (ms). Owner and admins only; null otherwise.
  statusChangedAt: number | null;
  // Owner only; null otherwise. Handle changes require 30 days between updates.
  handleChangedAt: number | null;
}

export interface StreamerDirectory {
  streamers: Streamer[];
  nextCursor: string | null;
}

export interface Entry {
  id: string;
  streamerId: string;
  authorId: string;
  author: string;
  avatar: string | null;
  // Author preset (0..17) or null.
  avatarPreset: number | null;
  kind: EntryKind;
  title: string;
  body: string;
  category: string;
  createdAt: number;
  endsAt: number | null;
  revealed: boolean;
  options: string[];
  counts: number[] | null;
  total: number;
  likes: number;
  dislikes: number;
  comments: number;
  reaction: Reaction;
  myVote: number | null;
  // Official Ideas board only; null elsewhere.
  status: EntryStatus | null;
  // Reason shown for `declined`.
  statusReason: string | null;
  // Viewer has an open report.
  reported: boolean;
  // Mash state; null for other kinds. `counts` holds players per side.
  mash: MashState | null;
  // A topic that was on stream, or is there now. Absent for an entry without a time range.
  onStream?: TopicOnStream;
  // The stored translation for the language of the reader. Null: this entry needs none, or its translation
  // failed a check. Absent: the server has no result yet.
  translation?: EntryText | null;
  // Set by the page: the entry shows its translation, or the original text that the reader selected.
  translated?: "shown" | "original";
}

// The text of an entry that a person typed.
export interface EntryText {
  title: string;
  body: string;
  options: string[];
  // The language of the original text, for the label of a translation. Absent when it is not sure.
  from?: Locale;
}

// Sides use entry options; each viewer's vote selects their side.
export interface MashState {
  durationS: number;
  // Stored phase. Use mashPhaseAt() for the current phase.
  phase: MashPhase;
  startsAt: number | null;
  endsAt: number | null;
  // Winning side; -1 for a draw, null until finished.
  winner: number | null;

  totals: number[];
  // Accounts with at least one tap.
  players: number;

  assisted: number;
}

export interface CommentMention {
  userId: string;
  start: number;
  end: number;
}

export interface MentionCandidate {
  id: string;
  name: string;
  avatar: string | null;
  avatarPreset: number | null;
  handle: string | null;
}

// One switch for each kind of notification.
export interface NotificationSwitches {
  replies: boolean;
  mentions: boolean;
  topics: boolean;
  polls: boolean;
  comments: boolean;
  pollClosed: boolean;
}

// The in-app switches, and the switches of browser push and of the email digest. A push and an email copy in-app
// notifications, so they need both.
export interface NotificationPreferences extends NotificationSwitches {
  push: NotificationSwitches;
  email: NotificationSwitches;
  // The email digest comes each day. False: each week.
  emailDaily: boolean;
}

export type NotificationGroupKind = (typeof NOTIFICATION_GROUP_KINDS)[number];

// `held`: posts on the own page that the AI review holds (docs/moderation.md#ai-review). One row for the page, made
// from the held posts when the list loads.
export type NotificationKind = "reply" | "mention" | NotificationGroupKind | "held";

// The list filters of the notification panel.
export const NOTIFICATION_FILTERS = ["all", "unread", "mentions"] as const;
export type NotificationFilter = (typeof NOTIFICATION_FILTERS)[number];

// A single notification (a reply or a mention) or a group. A group has one row for many events of one kind on one
// page or entry: new topics, new polls, new comments, or a closed poll.
export interface NotificationItem {
  id: string;
  kind: NotificationKind;
  // The events in a group that still exist. 1 for a single notification.
  count: number;
  // The comment of a single notification.
  commentId: string | null;
  entryId: string | null;
  // The title of the entry: the topic or poll of a reply, a mention, a comment group or a closed poll. Null for a
  // group of new topics or new polls.
  title: string | null;
  handle: string;
  href: string;
  // The author of a single notification.
  actor: string | null;
  // The time of the newest event.
  createdAt: number;
  read: boolean;
}

// One event of a group: a new topic or poll, or a new comment.
export interface NotificationGroupItem {
  id: string;
  // The title of a new topic or poll.
  title: string | null;
  actor: string;
  href: string;
  createdAt: number;
}

export interface NotificationSnapshot {
  notifications: NotificationItem[];
  nextCursor: string | null;
  // Unread single notifications and unread groups.
  unreadCount: number;
  preferences: NotificationPreferences;
  // The public key that a browser subscribes with (VAPID). Null when the server sends no browser push.
  pushKey: string | null;
  // The address that gets the email digest. Null when the server sends no email, or the account has no verified address.
  emailTo: string | null;
}

// The text of a comment before one edit. Only the page owner and admins can read it.
export interface CommentRevision {
  text: string;
  mentions: CommentMention[];
  // When this text was written, and when an edit replaced it.
  writtenAt: number;
  editedAt: number;
}

export interface Comment {
  editedAt?: number | null;
  mentions?: CommentMention[];
  id: string;
  entryId: string;
  // Empty when removed.
  authorId: string;
  // Empty when removed.
  author: string;
  avatar: string | null;
  // Author preset (0..17); null when removed.
  avatarPreset: number | null;
  // Empty when removed.
  text: string;
  createdAt: number;
  parentId: string | null;
  likes: number;
  liked: boolean;
  // Deleted parent with replies. Render "Comment removed" and retain the thread.
  removed: boolean;
  // Show "Reported" and hide Report when true.
  reported: boolean;
  // The stored translation for the language of the reader. Null: this comment needs none, or its translation
  // failed a check. Absent: the server has no result yet.
  translation?: { text: string; mentions: CommentMention[]; from?: Locale } | null;
  // The "Answered" mark of the page owner; absent when the comment has none.
  answer?: CommentAnswer;
  // A reply of a thread: the name of the author of its parent, empty when the parent was removed. The parent may
  // not be among the loaded replies.
  parentAuthor?: string;
}

export interface CommentAnswer {
  // The page owner is replying now: one range has no end.
  replying: boolean;
  // Each time that the page owner replied, oldest first. Never empty.
  ranges: AnswerRange[];
}

/** The time that a topic was on stream, from the automatic time ranges of its card and of its comments. */
export interface TopicOnStream {
  // The card of the topic is on a live stream now: one range of the topic has no end.
  live: boolean;
  // Each time that the card of the topic was on a live stream, oldest first. It can be empty: then only comments
  // of the topic have a range.
  ranges: AnswerRange[];
  // The top-level comments of the topic that are not removed: how many have a range, and how many there are.
  answered: number;
  total: number;
}

export interface AnswerRange {
  id: string;
  // "Start replying".
  startedAt: number;
  // "End replying". Null: the page owner is replying now.
  endedAt: number | null;
  // Who started the range: the overlay on a live stream, or the page owner on the page.
  source: AnswerRangeSource;
  // The stream that was live at the start. Null: the page was not live.
  stream: AnsweredStream | null;
  // One link for each platform where the stream was live, in the order YouTube, Twitch, Kick, then the others.
  links: AnswerRangeLink[];
}

export interface AnsweredStream {
  title: string;
  // The title in the language of the reader, when the title is a scheduled stream with a stored translation.
  titleTranslation?: string | null;
  // The earliest start of the stream on its platforms. Without a link, the start of the range.
  startedAt: number;
}

export interface AnswerRangeLink {
  platform: StreamPlatform;
  // The address of the stream, with the time code of the start when the platform accepts one.
  url: string;
  // Seconds after the start of the stream on this platform when the reply started; the page owner can change it.
  offsetSeconds: number;
  // The same for the end of the reply. Null while replying, and for a mark from before the end was kept.
  endOffsetSeconds: number | null;
}

// Top-level comment with replies flattened oldest first (`?view=thread`).
// A root comment with a window of its replies, oldest first: `earlierReplies` older ones come before `replies`, and
// the rest of `replyCount` after them. `GET /api/comments/:id/replies` loads more.
export interface CommentThread extends Comment {
  replies: Comment[];
  replyCount: number;
  earlierReplies: number;
}

export interface BoardSnapshot {
  streamer: Streamer;
  entries: Entry[];
  nextCursor: string | null;
  revision: number;
  serverNow: number;
}

export interface DiscussionSnapshot {
  comments: Comment[];
  nextCursor: string | null;
}

// Paged top-level comments with their replies (`?view=thread`).
export interface ThreadSnapshot {
  comments: CommentThread[];
  nextCursor: string | null;
}

export interface LiveSnapshot {
  type: "snapshot";
  revision: number;
  serverNow: number;
  // `byOwner`: the page owner wrote the poll. Automatic overlay selection uses only these polls.
  polls: (Pick<Entry, "id" | "title" | "kind" | "options" | "endsAt" | "revealed" | "counts" | "total" | "mash"> & {
    byOwner: boolean;
  })[];
  // Always sent by the live room; optional in loaders.
  overlay?: OverlayPublic | null;
}

// Live Mash totals at 5 Hz during a battle.
export interface MashTick {
  type: "mash";
  id: string;
  phase: MashPhase;
  totals: number[];
  // Whole seconds.
  left: number;
  endsAt: number | null;
  players: number;
  assisted: number;
  // Host's tap rate across all players.
  tps: number;
  serverNow: number;
}

// `ref`: poll, topic or Community card ID, or null.
export interface OverlaySourceRef {
  type: OverlaySource;
  ref: string | null;
}

// Owner control state (`GET /api/overlay`).
export interface OverlayState {
  showResults: boolean;
  message: string;
  messageStyle: OverlayMessageStyle;
  // The seconds that the message banner stays on stream (app/lib/overlay-message.ts). 0: until the owner hides it.
  messageHideAfter: number;
  // Server time when the message banner hides. 0: no end. A time in the past: the banner does not show.
  messageUntil: number;
  // Orientation, settings and grid cells of the layers. Public: OBS renders them.
  layers: OverlayLayers;
  // Server time when the chat test ends. A time in the past (0 by default) means no test.
  chatTestUntil: number;
  revision: number;
}

// Public state. `message` is empty unless the message layer is on stream, and after `messageUntil`.
export type OverlayPublic = OverlayState;

export type ApplicationStatus = "pending" | "approved" | "rejected";

export interface StreamerApplication {
  id: string;
  links: string[];
  note: string;
  status: ApplicationStatus;
  createdAt: number;
  updatedAt: number;
  reviewedAt: number | null;
}

export interface StreamerAccess {
  admin: boolean;
  canCreateStreamer: boolean;
  application: StreamerApplication | null;
}

export interface ApplicationReviewItem extends StreamerApplication {
  userId: string;
  name: string;
  email: string;
}

export interface ApplicationQueue {
  applications: ApplicationReviewItem[];
  nextCursor: string | null;
}

export type ReportReason = "illegal" | "harassment" | "spam" | "privacy" | "other";
export type ReportStatus = "open" | "actioned" | "dismissed";
export type ReportTargetKind = "entry" | "comment";

export interface ContentReport {
  id: string;
  targetKind: ReportTargetKind;
  targetId: string;
  reason: ReportReason;
  details: string;
  snapshot: string;
  status: ReportStatus;
  createdAt: number;
  resolvedAt: number | null;
  // Null after reporter account deletion.
  reporterName: string | null;
  // Null after page deletion.
  streamerHandle: string | null;
  // Containing topic or poll; null after deletion.
  entryId: string | null;
}

export interface ReportQueue {
  reports: ContentReport[];
  nextCursor: string | null;
}

export interface EventTopic {
  id: string;
  title: string;
  category: string;
}

// A platform where the same stream also runs, which the schedule import found.
export interface StreamLink {
  platform: StreamPlatform;
  url: string;
}

// The picture of a scheduled stream: a YouTube thumbnail (16:9) or a Twitch category cover (3:4).
export interface StreamImage {
  url: string;
  // The smaller copy for a schedule row; the same as `url` for a cover.
  small: string;
  kind: "thumbnail" | "cover";
}

// One occurrence per row; weekly occurrences share `seriesId`.
export interface StreamEvent {
  id: string;
  seriesId: string | null;
  title: string;
  notes: string;
  startsAt: number;
  durationMin: number;
  platform: StreamPlatform;
  // The address that the owner entered.
  url: string;
  // The stream that StreamBullets published on `platform`. Public links take it over `url`. Null: none.
  publishedUrl: string | null;
  // Current status: scheduled, live, ended or cancelled.
  status: StreamEventStatus;
  vodUrl: string | null;
  // Weekday bits: 0 = Sunday. Zero means one-off.
  repeatDays: number;
  // Last allowed series occurrence; null if unlimited.
  repeatUntil: number | null;
  // Owner's scheduling zone. Viewers use their own zone.
  tz: string;
  topics: EventTopic[];
  // The same stream on other platforms, with the address there.
  alsoOn: StreamLink[];
  // The Twitch category with its cover, and the picture from the connected channels (the YouTube thumbnail
  // first). Null: none.
  category: { name: string; cover: string | null } | null;
  image: StreamImage | null;
  // The game that the owner picked for a single stream (a Twitch category). Null: none.
  game: { id: string; name: string } | null;
  // Last change: the DTSTAMP of the download and the feed.
  updatedAt: number;
  // iCalendar SEQUENCE: each update raises it by one.
  sequence: number;
  // The owner took the stream off the schedule. Only the owner gets such a stream.
  hidden: boolean;
  // The text in the language of the reader. Null: no translation is necessary. Absent: not translated yet.
  translation?: { title: string; notes: string } | null;
}

// `buttonTarget`: `tab:<view>` or HTTPS URL.
export interface CommunityCard {
  id: string;
  icon: CardIcon | null;
  title: string;
  body: string;
  buttonLabel: string | null;
  buttonTarget: string | null;
  // The text in the language of the reader. Null: no translation is necessary. Absent: not translated yet.
  translation?: { title: string; body: string; buttonLabel: string | null } | null;
}

// External support link. `label` applies only to `other`.
export interface SupportLink {
  id: string;
  kind: SupportLinkKind;
  label: string | null;
  url: string;
}

export interface SupportSettings {
  links: SupportLink[];

  visible: boolean;

  card: boolean;
}

// Public content for non-poll overlay sources.
/** A top-level comment of the topic of the topic layer, as the topic card of the overlay shows it. */
export interface OverlayComment {
  id: string;
  // The card steps through the comments in the order of this time, then of `id`.
  createdAt: number;
  author: string;
  avatar: string | null;
  avatarPreset: number | null;
  text: string;
  mentions: CommentMention[];
  likes: number;
  // The stored translation, as `Comment.translation`.
  translation?: Exclude<Comment["translation"], undefined>;
  // Only in the list of the owner: the comment has a time range, as `answered` of `TopicOnStream` counts it.
  answered?: boolean;
}

export interface OverlayData {
  // Polls and Mash Battles for the picker: the page owner's first, then newest first. `author` is the display name.
  polls: { id: string; title: string; mash: boolean; author: string; byOwner: boolean }[];
  topics: {
    id: string;
    title: string;
    category: string;
    author: string;
    avatar: string | null;
    avatarPreset: number | null;
    likes: number;
    // Only for the owner, and only for a topic with a time range: the time of the topic on stream.
    onStream?: TopicOnStream;
  }[];
  cards: {
    id: string;
    icon: CardIcon | null;
    title: string;
    body: string;
    label: string | null;
    target: string | null;
  }[];

  next: { title: string; startsAt: number } | null;

  support: { kind: SupportLinkKind; label: string | null; url: string } | null;

  // The comment that the topic card shows in place of its topic, or null. It has a translation only when the card
  // shows the translation (`commentText` and `commentLocale` of the topic layer).
  topicComment: OverlayComment | null;
  // The comments that the card can show, as `items` of `topicComments`, with the translation of `topicComment`. A
  // step of the card shows its comment from this list at once, before the page loads again.
  topicCards?: OverlayComment[];
  // Only for the owner. `items`: the comments that the card can show, the oldest first and a maximum of 50, with
  // their translations to the language of the owner. Past 50, the comments without an answer are the ones listed.
  // `total`: all such comments of the topic, and `answered`: how many of them have an answer. `reply`: the newest
  // automatic time range of what the card shows, its comment or else its topic. Null without one.
  topicComments?: { items: OverlayComment[]; total: number; answered: number; reply: AnswerRange | null };
}

export type ModerationTarget = (typeof MODERATION_TARGETS)[number];

// Viewer report reasons plus impersonation.
export const MODERATION_REASONS = ["illegal", "harassment", "spam", "privacy", "impersonation", "other"] as const;
export type ModerationReason = (typeof MODERATION_REASONS)[number];

export const PAGE_ACTIONS = ["freeze", "unfreeze", "suspend", "unsuspend"] as const;

// What a signed-in account can do on a page (docs/moderation.md). `blocked`: the page owner or an admin blocked the
// account on this page. `restricted`: an admin restricted the account on the whole site. Both keep read access.
export type Participation = "ok" | "blocked" | "restricted";

// One blocked account in the Blocked accounts list of Streamer tools.
export interface PageBlock {
  userId: string;
  name: string;
  avatar: string | null;
  avatarPreset: number | null;
  reason: string;
  source: "page" | "report";
  createdAt: number;
  // The page hides the topics, polls, and comments of this account.
  hidden: boolean;
}

// A post that the AI review held (docs/moderation.md#ai-review), in the review queue of the page owner. `care`: the
// check read signs of self-harm. The queue shows it as "May need support", not as a violation.
export interface HeldPost {
  id: string;
  kind: (typeof HELD_POST_KINDS)[number];
  flag: (typeof HELD_POST_FLAGS)[number];
  care: boolean;
  author: { id: string; name: string; avatar: string | null; avatarPreset: number | null };
  title: string;
  body: string;
  options: string[];
  // The topic or poll of a comment or an edit.
  entry: { id: string; kind: EntryKind; title: string } | null;
  // The page of the post: the own page, or the official Ideas board for an administrator.
  page: { handle: string; name: string; official: boolean };
  createdAt: number;
  // The text in the language of the owner. Undefined: none is stored yet.
  translation?: ReportTranslation | null;
}

// An own held post, as its author sees it on the page: "Awaiting review". The author never sees why.
export interface OwnHeldPost {
  id: string;
  kind: (typeof HELD_POST_KINDS)[number];
  entryId: string | null;
  commentId: string | null;
  title: string;
  body: string;
  options: string[];
  createdAt: number;
}

// The moderation state of the author of a reported item. `handle`: the page of the author, if any. `pageOwner`: the
// author owns the reported page. `admin`: the author is an administrator; block and restriction are not available.
export interface ReportAuthorState {
  handle: string | null;
  blocked: boolean;
  restricted: boolean;
  pageOwner: boolean;
  admin: boolean;
}

// A report snapshot in the language of the admin. Null: no translation is necessary or none is available.
export interface ReportTranslation {
  text: string;
  from?: Locale;
}
export type PageAction = (typeof PAGE_ACTIONS)[number];

// `off`: skip; `report`: allow and log missing step-up; `enforce`: block.
export type StepUpMode = "off" | "report" | "enforce";

// `none`: allowed. `keys`: fewer than two keys. `step_up`: no check in 15 minutes. Blocking states apply only
// in enforce mode.
export type StepUpNeed = "none" | "keys" | "step_up";

export interface StepUpStatus {
  mode: StepUpMode;
  keys: number;
  requiredKeys: number;
  // Session step-up time; null if absent.
  verifiedAt: number | null;
  // Step-up expiry (15 minutes); null if stale.
  freshUntil: number | null;
  // Key registration eligibility and refusal reason.
  canRegister: boolean;
  registerBlock: "none" | "sign_in_again" | "step_up" | "limit";
  need: StepUpNeed;
  serverNow: number;
}

export interface SecurityKey {
  id: string;
  name: string;
  createdAt: number | null;
  lastUsedAt: number | null;
  backedUp: boolean;
  transports: string[];
}

// Admin-visible identity; omit placeholder emails.
export interface AdminPerson {
  id: string | null;
  name: string;
  avatar: string | null;
  avatarPreset: number | null;
}

export interface ModerationEvent {
  id: string;
  action: string;
  reason: string;
  note: string;
  notifyOwner: boolean;
  actor: string | null;
  createdAt: number;
}

export interface AdminPage {
  id: string;
  handle: string;
  name: string;
  logo: string | null;
  avatar: string | null;
  ownerAvatarPreset: number | null;
  isOfficial: boolean;
  status: StreamerStatus;
  statusReason: string | null;
  statusChangedAt: number | null;
  owner: AdminPerson & { email: string };
  topics: number;
  polls: number;
  // Newest first; maximum 10.
  history: ModerationEvent[];
}

export interface AdminPageList {
  pages: AdminPage[];
  nextCursor: string | null;
}

export type ReportGroupFilter = "open" | "resolved" | "all";

export interface ReportGroup {
  // `own`: the admin who reads the list owns this page.
  streamer:
    | (Pick<AdminPage, "id" | "handle" | "name" | "logo" | "avatar" | "ownerAvatarPreset" | "status"> & {
        own: boolean;
      })
    | null;
  streamerId: string;

  reports: number;

  items: number;
  open: number;
  last30Days: number;
  newest: number;
  reasons: { reason: ReportReason; count: number }[];
}

export interface ReportGroupList {
  groups: ReportGroup[];
  // Null on the last page.
  next: string | null;
}

export interface ReportItemReport {
  id: string;
  reason: ReportReason;
  details: string;
  status: ReportStatus;
  createdAt: number;
  reporter: AdminPerson | null;
}

// Reports grouped by topic, poll or comment.
export interface ReportItem {
  targetKind: ReportTargetKind;
  targetId: string;
  // Containing entry; null after deletion.
  entryId: string | null;
  snapshot: string;
  author: AdminPerson | null;
  // Null when the author account is gone.
  authorState: ReportAuthorState | null;
  // The stored translation of the snapshot for the admin. Absent: none is stored yet; the client can ask for one.
  translation?: ReportTranslation | null;
  // Open while any report is open; otherwise the resolution.
  status: ReportStatus;
  resolvedAt: number | null;
  // Total filtered reports; `reports` includes only the newest.
  reportCount: number;
  openCount: number;
  reasons: { reason: ReportReason; count: number }[];
  // Newest reports, bounded by a fixed limit.
  reports: ReportItemReport[];
}

export interface ReportItemList {
  streamer: ReportGroup["streamer"];
  items: ReportItem[];
  // Null on the last page.
  next: string | null;
}
