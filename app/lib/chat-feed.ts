import {
  EMOTE_HOSTS,
  type ActivityChat,
  type ActivityEvent,
  type ActivityFragment,
  type ActivityMessage,
  type ActivityPlatform,
  type ActivitySupport,
} from "./activity";
import { alertFace, type AlertFace } from "./alert-feed";
import { alertShownOn, type AlertView } from "./alerts";

/**
 * The merged overlay chat as a pure state machine (issue #663). It consumes the activity feed of #662 and decides
 * which rows the chat layer shows and in which phase. It reads no clock and no randomness: every action carries the
 * time, so the same actions always give the same rows.
 *
 * - Rows keep the local arrival order (`seq`). The platform's `sentAt` never reorders them.
 * - A reconnect snapshot is authoritative for its window. It never animates and never replays.
 * - Live messages wait in a short queue. A burst favours the newest messages over animation.
 * - Moderation removes rows and queued messages. Nothing here ever runs a chat command.
 * - A live message that the AI check reads (`hold`) waits that long before its queue. A `flag` event keeps it off, or
 *   takes it off the screen when the check answered late. A `release` of the owner lets it enter after all.
 * - An alert with the mark in chat is one row in the same flow (issue #1043). It has no text of the supporter, and
 *   moderation of chat does not remove it.
 */

export const CHAT_LIMITS = {
  maxRows: 40,
  maxPending: 8,
  /** Rows in their exit animation at once. Extra leaving rows vanish at once. */
  maxLeaving: 8,
  lifetimeMs: 120_000,
  removedHoldMs: 1_400,
  /** The slide-in of a new row (ROW_MOTION in use-row-motion.ts). */
  enterMs: 520,
  /** The fade-out of a leaving row (wasteland.css). */
  leaveMs: 300,
  enterIntervalMs: 150,
  burstThreshold: 4,
  maxDisplayChars: 200,
  maxBadges: 2,
} as const;

export type ChatLimits = { readonly [K in keyof typeof CHAT_LIMITS]: number };

/** Ids of moderated messages that the state remembers, so a late duplicate never shows a removed message again. */
export const MAX_REMOVED_IDS = 1_000;

/** Flagged messages that the state keeps for a release of the owner. The oldest go first. */
export const MAX_FLAGGED = 50;

/** IDs of marked alerts that the state remembers, so the state of the alerts that comes again makes no second row. */
export const MAX_MARKED_IDS = 50;

/** The snapshot size of the producer (SNAPSHOT_SIZE in channel-ingest-limits.ts). A full snapshot has a window. */
const FULL_SNAPSHOT = 100;

export type RowPhase = "entering" | "shown" | "removed" | "leaving";

/** What each row has: its place in the flow, its times, and its phase. */
interface RowBase {
  id: string;
  /** Local arrival order. Rows are always sorted by it. */
  seq: number;
  /** Server time of the message (from the feed), or of the start of the alert. */
  receivedAt: number;
  /** Local time from which the row's lifetime counts (for a snapshot row: its server time in local terms). */
  shownAt: number;
  phase: RowPhase;
  /** Local time the current phase started. */
  phaseAt: number;
  /** True only for a row that slides in. Snapshot rows and burst rows never animate. */
  animate: boolean;
}

/** A chat message. */
export interface MessageRow extends RowBase {
  platform: ActivityPlatform;
  userId: string;
  name: string;
  badges: { id: string; label: string }[];
  fragments: ActivityFragment[];
  truncated: boolean;
  /** True when the message is a chat command (`!word`), so turning on hideCommands can remove it later. */
  command: boolean;
  /** A message row marks no alert. */
  alert?: never;
}

/**
 * The mark of an alert in chat: one highlight row with who and what. It has no user ID and no text of the supporter,
 * so no moderation event names it.
 */
export interface AlertRow extends RowBase {
  alert: AlertFace;
}

/** A row of the chat: a message, or the mark of an alert. `alert` tells them apart. */
export type ChatRow = MessageRow | AlertRow;

/** A message that waits for the AI check until the local time `until`. */
export interface HeldRow {
  row: MessageRow;
  until: number;
}

/**
 * A flagged message, with a local time for its release limit: the time of its flag, or for a message that came
 * flagged (a snapshot), the local time of the message.
 */
export interface FlaggedRow {
  row: MessageRow;
  at: number;
}

export interface ChatState {
  /** Goes up at each reset (a `reset` action or an `unavailable` message). Rows from an earlier epoch never fade. */
  epoch: number;
  /** Local time of the latest action that changed the state: the time a row that this action dropped went. */
  at: number;
  seq: number;
  /** Visible rows, oldest first. */
  rows: ChatRow[];
  /** Live messages waiting to enter, oldest first. */
  pending: ChatRow[];
  /** Live messages that wait for the AI check (`hold`), oldest first. Each enters the queue at its `until`. */
  held: HeldRow[];
  /** Messages that the AI check flagged, oldest first (bounded by MAX_FLAGGED). A release lets one enter. */
  flagged: FlaggedRow[];
  /** Ids of moderated messages (bounded by MAX_REMOVED_IDS, oldest forgotten first). */
  removed: ReadonlySet<string>;
  /** IDs of the alerts that got a mark, the oldest first (bounded by MAX_MARKED_IDS). */
  marked: readonly string[];
}

export interface ChatOptions {
  hideCommands: boolean;
  limits?: Partial<ChatLimits>;
}

/**
 * `now` is local time (Date.now()). `serverOffset` is server time minus local time; it places snapshot rows in
 * local time for their lifetime. Without it the clocks are taken as equal.
 *
 * `filter` applies a changed hideCommands setting to what is already on screen. Turning it on sends shown command
 * rows to `leaving` and drops queued ones. Turning it off changes nothing: hidden commands were never kept, so only
 * new messages show commands again.
 */
export type ChatAction =
  | { type: "message"; message: ActivityMessage; now: number; serverOffset?: number }
  | { type: "tick"; now: number }
  | { type: "filter"; hideCommands: boolean; now: number }
  /** The output now shows `platform` only: the rows of the other platforms leave and do not come back. */
  | { type: "platform"; platform: ActivityPlatform; now: number }
  /** An alert with the mark in chat (`chatMark` in alert-feed.ts selects it). Each alert ID gets one row. */
  | { type: "alert"; alert: AlertView; now: number }
  | { type: "reset" };

export function initialChatState(): ChatState {
  return {
    epoch: 0,
    at: 0,
    seq: 0,
    rows: [],
    pending: [],
    held: [],
    flagged: [],
    removed: new Set<string>(),
    marked: [],
  };
}

// Leading white space and invisible format characters (ZWJ, BOM, bidi marks) are skipped. "！" is the full-width "!".
const COMMAND = /^[\s\p{Cf}]*[!！][\p{L}\p{N}_-]{1,32}(?:\s|$)/u;

/** A message whose first visible text is `!word` (like `!jump` or `！jump`). The overlay can hide these. */
export function isChatCommand(text: string): boolean {
  return COMMAND.test(text);
}

let segmenter: Intl.Segmenter | null = null;

/** The user-perceived characters of a text: an emoji sequence or a letter with combining marks is one. */
export function graphemes(text: string): string[] {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return Array.from(segmenter.segment(text), (part: Intl.SegmentData): string => part.segment);
}

/**
 * The URL of an emote image, or null when it must not load: only HTTPS on the default port from EMOTE_HOSTS, with
 * no user name or password.
 */
export function safeEmoteUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const allowed: boolean =
      parsed.protocol === "https:" &&
      EMOTE_HOSTS.includes(parsed.hostname) &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === "";
    return allowed ? parsed.href : null;
  } catch {
    return null;
  }
}

function sourceFragments(chat: ActivityChat): ActivityFragment[] {
  if (chat.fragments.length > 0) return chat.fragments;
  return chat.text ? [{ type: "text", text: chat.text }] : [];
}

function safeDisplayFragment(fragment: ActivityFragment): ActivityFragment {
  return fragment.type === "emote" && safeEmoteUrl(fragment.url) === null
    ? { type: "text", text: fragment.name }
    : fragment;
}

/**
 * The fragments to show, cut to `maxChars` user-perceived characters. A cut never splits an emoji sequence or a
 * combining mark. An emote counts as one character. An emote with a URL outside EMOTE_HOSTS becomes its name as
 * text (the parser already refuses those; this is defence in depth).
 */
export function displayFragments(
  chat: ActivityChat,
  maxChars: number,
): { fragments: ActivityFragment[]; truncated: boolean } {
  const source: ActivityFragment[] = sourceFragments(chat);
  const fragments: ActivityFragment[] = [];
  let left: number = Math.max(0, Math.floor(maxChars));
  for (const fragment of source) {
    const part: ActivityFragment = safeDisplayFragment(fragment);
    if (part.type === "emote") {
      if (left === 0) return { fragments, truncated: true };
      fragments.push(part);
      left -= 1;
      continue;
    }
    if (!part.text) continue;
    const chars: string[] = graphemes(part.text);
    if (chars.length > left) {
      if (left > 0) fragments.push({ type: "text", text: chars.slice(0, left).join("") });
      return { fragments, truncated: true };
    }
    fragments.push(part);
    left -= chars.length;
  }
  return { fragments, truncated: false };
}

function limitsOf(options: ChatOptions): ChatLimits {
  return { ...CHAT_LIMITS, ...options.limits };
}

function toRow(chat: ActivityChat, seq: number, limits: ChatLimits): MessageRow {
  const { fragments, truncated } = displayFragments(chat, limits.maxDisplayChars);
  return {
    id: chat.id,
    seq,
    platform: chat.platform,
    userId: chat.user.id,
    name: chat.user.displayName || chat.user.login || "",
    badges: chat.badges.slice(0, limits.maxBadges).map((badge) => ({ id: badge.id, label: badge.label })),
    fragments,
    truncated,
    receivedAt: chat.receivedAt,
    shownAt: 0,
    phase: "shown",
    phaseAt: 0,
    animate: false,
    command: isChatCommand(chat.text),
  };
}

function hidden(chat: ActivityChat, options: ChatOptions): boolean {
  return options.hideCommands && isChatCommand(chat.text);
}

/** The rows that `gone` matches leave the screen, and the waiting rows that it matches never enter. */
function dismiss(state: ChatState, gone: (row: ChatRow) => boolean, now: number): ChatState {
  let changed = false;
  const rows: ChatRow[] = state.rows.map((row: ChatRow): ChatRow => {
    if (!gone(row) || !active(row)) return row;
    changed = true;
    return { ...row, phase: "leaving", phaseAt: now, animate: false };
  });
  const pending: ChatRow[] = state.pending.filter((row: ChatRow): boolean => !gone(row));
  if (pending.length !== state.pending.length) changed = true;
  const held: HeldRow[] = state.held.filter((item: HeldRow): boolean => !gone(item.row));
  if (held.length !== state.held.length) changed = true;
  return changed ? { ...state, rows, pending, held } : state;
}

/** Removes the shown and queued command rows when hideCommands turns on (see ChatAction `filter`). */
function dismissCommands(state: ChatState, now: number): ChatState {
  return dismiss(state, (row: ChatRow): boolean => row.alert === undefined && row.command, now);
}

/** True for a row that an output for `platform` only does not show. A mark follows the rule of its alert. */
function otherPlatform(row: ChatRow, platform: ActivityPlatform): boolean {
  return row.alert === undefined ? row.platform !== platform : !alertShownOn(row.alert, platform);
}

function active(row: ChatRow): boolean {
  return row.phase === "entering" || row.phase === "shown";
}

function remember(removed: ReadonlySet<string>, ids: readonly string[]): ReadonlySet<string> {
  if (ids.length === 0) return removed;
  const next = new Set<string>(removed);
  for (const id of ids) {
    next.delete(id);
    next.add(id);
  }
  if (next.size <= MAX_REMOVED_IDS) return next;
  const keep: string[] = [...next].slice(next.size - MAX_REMOVED_IDS);
  return new Set<string>(keep);
}

/** The local time of the newest promotion (a promotion sets `shownAt` to its time). */
function lastPromotion(rows: readonly ChatRow[]): number {
  let latest: number = Number.NEGATIVE_INFINITY;
  for (const row of rows) if (row.shownAt > latest) latest = row.shownAt;
  return latest;
}

function advanceRow(row: ChatRow, now: number, limits: ChatLimits): ChatRow | null {
  if (row.phase === "leaving" && now - row.phaseAt >= limits.leaveMs) return null;
  if (row.phase === "removed" && now - row.phaseAt >= limits.removedHoldMs) return null;
  if (active(row) && now - row.shownAt >= limits.lifetimeMs) return { ...row, phase: "leaving", phaseAt: now };
  if (row.phase === "entering" && now - row.phaseAt >= limits.enterMs) return { ...row, phase: "shown", phaseAt: now };
  return row;
}

/**
 * Moves time forward: ends finished phases, retires expired rows, promotes queued messages and enforces the row
 * bound. Returns the same object when nothing changes.
 */
function advance(state: ChatState, now: number, limits: ChatLimits): ChatState {
  let changed = false;
  let rows: ChatRow[] = [];
  for (const row of state.rows) {
    const next: ChatRow | null = advanceRow(row, now, limits);
    if (next !== row) changed = true;
    if (next !== null) rows.push(next);
  }
  let pending: ChatRow[] = state.pending;
  let held: HeldRow[] = state.held;
  if (held.some((item: HeldRow): boolean => item.until <= now)) {
    changed = true;
    pending = queue(
      pending,
      held.filter((item: HeldRow): boolean => item.until <= now).map((item: HeldRow): ChatRow => item.row),
      limits,
    );
    held = held.filter((item: HeldRow): boolean => item.until > now);
  }
  if (pending.length > 0 && now - lastPromotion(rows) >= limits.enterIntervalMs) {
    changed = true;
    if (pending.length > limits.burstThreshold) {
      // A burst: the queue holds the newest messages. Show them all at once, without animation.
      rows = [...rows, ...pending.map((row) => ({ ...row, phase: "shown" as const, shownAt: now, phaseAt: now }))];
      pending = [];
    } else {
      const [next, ...rest] = pending;
      rows = [...rows, { ...next, phase: "entering", shownAt: now, phaseAt: now, animate: true }];
      pending = rest;
    }
  }
  const bounded: ChatRow[] = bound(rows, now, limits, true);
  if (bounded !== rows) {
    changed = true;
    rows = bounded;
  }
  return changed ? { ...state, rows, pending, held } : state;
}

/** The queue with `rows` at its end. A full queue drops its oldest message: fresh chat matters more than complete chat. */
function queue(pending: readonly ChatRow[], rows: readonly ChatRow[], limits: ChatLimits): ChatRow[] {
  const next: ChatRow[] = [...pending, ...rows];
  return next.length > limits.maxPending ? next.slice(next.length - limits.maxPending) : next;
}

/**
 * At most `maxRows` rows that are not leaving: the oldest extra rows leave (or vanish at once when `animate` is
 * false). Leaving rows are capped at `maxLeaving`, so a burst never piles up exit animations.
 */
function bound(rows: ChatRow[], now: number, limits: ChatLimits, animate: boolean): ChatRow[] {
  const leavingOf = (list: readonly ChatRow[]): number =>
    list.filter((row: ChatRow): boolean => row.phase === "leaving").length;
  let extra: number = rows.length - leavingOf(rows) - limits.maxRows;
  let next: ChatRow[] = rows;
  if (extra > 0) {
    next = [];
    for (const row of rows) {
      if (extra > 0 && row.phase !== "leaving") {
        extra -= 1;
        if (animate) next.push({ ...row, phase: "leaving", phaseAt: now });
        continue;
      }
      next.push(row);
    }
  }
  let drop: number = leavingOf(next) - limits.maxLeaving;
  if (drop <= 0) return next;
  return next.filter((row: ChatRow): boolean => {
    if (drop <= 0 || row.phase !== "leaving") return true;
    drop -= 1;
    return false;
  });
}

/** True when the state has the message: on screen, queued, held or flagged. */
function knownChat(state: ChatState, id: string): boolean {
  const known = (row: ChatRow): boolean => row.id === id;
  return (
    state.removed.has(id) ||
    state.rows.some(known) ||
    state.pending.some(known) ||
    state.held.some((item: HeldRow): boolean => item.row.id === id) ||
    state.flagged.some((item: FlaggedRow): boolean => item.row.id === id)
  );
}

/** The flagged list with more messages, without its oldest past MAX_FLAGGED. */
function addFlagged(flagged: readonly FlaggedRow[], items: readonly FlaggedRow[]): FlaggedRow[] {
  const next: FlaggedRow[] = [...flagged, ...items];
  return next.length > MAX_FLAGGED ? next.slice(next.length - MAX_FLAGGED) : next;
}

function receiveChat(state: ChatState, chat: ActivityChat, options: ChatOptions, now: number): ChatState {
  const limits: ChatLimits = limitsOf(options);
  if (knownChat(state, chat.id) || hidden(chat, options)) return state;
  const seq: number = state.seq + 1;
  const row: MessageRow = toRow(chat, seq, limits);
  if (chat.flag !== undefined) return { ...state, seq, flagged: addFlagged(state.flagged, [{ row, at: now }]) };
  // A live message that the AI check reads waits for its answer. A message of a snapshot never waits.
  if (chat.live && chat.hold !== undefined && chat.hold > 0)
    return { ...state, seq, held: [...state.held, { row, until: now + chat.hold }] };
  return { ...state, seq, pending: queue(state.pending, [row], limits) };
}

/**
 * The AI check flagged a message. A held or queued message never enters. A message on screen (the check answered
 * after the hold) leaves at once, without the text of a removed row. The state keeps the message for a release.
 */
function flagChat(state: ChatState, id: string, now: number): ChatState {
  if (state.flagged.some((item: FlaggedRow): boolean => item.row.id === id)) return state;
  const found: MessageRow[] = [];
  const held: HeldRow[] = state.held.filter((item: HeldRow): boolean => {
    if (item.row.id !== id) return true;
    found.push(item.row);
    return false;
  });
  const pending: ChatRow[] = state.pending.filter((row: ChatRow): boolean => {
    if (row.alert !== undefined || row.id !== id) return true;
    found.push(row);
    return false;
  });
  const rows: ChatRow[] = state.rows.map((row: ChatRow): ChatRow => {
    if (row.alert !== undefined || row.id !== id || !active(row)) return row;
    found.push(row);
    return { ...row, phase: "leaving", phaseAt: now, animate: false };
  });
  if (found.length === 0) return state;
  const kept: MessageRow = { ...found[0], phase: "shown", animate: false, shownAt: 0, phaseAt: 0 };
  return { ...state, rows, pending, held, flagged: addFlagged(state.flagged, [{ row: kept, at: now }]) };
}

/**
 * The owner released a flagged message: it enters through the queue, as a new message. A message that was flagged
 * longer ago than the lifetime of a row stays off: the chat moved on. A command stays off while the layer hides
 * commands.
 */
function releaseChat(state: ChatState, id: string, now: number, options: ChatOptions): ChatState {
  const limits: ChatLimits = limitsOf(options);
  const item: FlaggedRow | undefined = state.flagged.find((entry: FlaggedRow): boolean => entry.row.id === id);
  if (item === undefined) return state;
  const flagged: FlaggedRow[] = state.flagged.filter((entry: FlaggedRow): boolean => entry !== item);
  const fresh: boolean = now - item.at < limits.lifetimeMs;
  if (!fresh || (options.hideCommands && item.row.command)) return { ...state, flagged };
  return { ...state, flagged, pending: queue(state.pending, [item.row], limits) };
}

/** Moderation names chat messages only: the mark of an alert stays. */
type Match = (row: MessageRow) => boolean;

function moderated(row: ChatRow, match: Match): boolean {
  return row.alert === undefined && match(row);
}

function moderate(
  state: ChatState,
  match: Match,
  phase: "removed" | "leaving",
  extraId: string | null,
  now: number,
): ChatState {
  const ids: string[] = extraId ? [extraId] : [];
  let changed = false;
  const rows: ChatRow[] = state.rows.map((row: ChatRow): ChatRow => {
    if (!moderated(row, match)) return row;
    ids.push(row.id);
    if (!active(row)) return row;
    changed = true;
    return { ...row, phase, phaseAt: now, animate: false };
  });
  const pending: ChatRow[] = state.pending.filter((row: ChatRow): boolean => {
    if (!moderated(row, match)) return true;
    ids.push(row.id);
    changed = true;
    return false;
  });
  const held: HeldRow[] = state.held.filter((item: HeldRow): boolean => {
    if (!match(item.row)) return true;
    ids.push(item.row.id);
    changed = true;
    return false;
  });
  const flagged: FlaggedRow[] = state.flagged.filter((item: FlaggedRow): boolean => {
    if (!match(item.row)) return true;
    ids.push(item.row.id);
    changed = true;
    return false;
  });
  const removed: ReadonlySet<string> = remember(state.removed, ids);
  if (!changed && removed === state.removed) return state;
  if (!changed) return { ...state, removed };
  return { ...state, rows, pending, held, flagged, removed };
}

/** The ID of the row that marks an alert. A chat message can have the ID of a support event. */
function markId(alert: Pick<AlertView, "id">): string {
  return `alert:${alert.id}`;
}

/**
 * The mark of an alert waits in the queue as a chat message does, so it enters in the flow of the rows. An alert ID
 * that has a mark gets no second one: the server sends the alert on stream again with each change of its state.
 */
function receiveAlert(state: ChatState, alert: AlertView, limits: ChatLimits): ChatState {
  if (state.marked.includes(alert.id)) return state;
  const seq: number = state.seq + 1;
  const row: AlertRow = {
    id: markId(alert),
    seq,
    alert: alertFace(alert),
    receivedAt: alert.startsAt,
    shownAt: 0,
    phase: "shown",
    phaseAt: 0,
    animate: false,
  };
  let pending: ChatRow[] = [...state.pending, row];
  if (pending.length > limits.maxPending) pending = pending.slice(pending.length - limits.maxPending);
  return { ...state, seq, pending, marked: [...state.marked, alert.id].slice(-MAX_MARKED_IDS) };
}

function receiveEvent(state: ChatState, event: ActivityEvent, now: number, options: ChatOptions): ChatState {
  switch (event.kind) {
    case "chat":
      return receiveChat(state, event, options, now);
    case "flag":
      return flagChat(state, `${event.platform}:${event.messageId}`, now);
    case "release":
      return releaseChat(state, `${event.platform}:${event.messageId}`, now, options);
    case "delete": {
      const id = `${event.platform}:${event.messageId}`;
      return moderate(state, (row: MessageRow): boolean => row.id === id, "removed", id, now);
    }
    case "ban":
    case "clear_user":
      return moderate(
        state,
        (row: MessageRow): boolean => row.platform === event.platform && row.userId === event.userId,
        "removed",
        null,
        now,
      );
    case "clear":
      return moderate(state, (row: MessageRow): boolean => row.platform === event.platform, "leaving", null, now);
    default:
      // `status` changes nothing on screen.
      return state;
  }
}

/**
 * The flagged messages that the owner released while this page was away: the snapshot has them without a flag. They
 * enter at once, before the cutoff of newer rows, with the limits of a release: the lifetime and the command filter.
 */
function releasedAway(
  flagged: readonly FlaggedRow[],
  ids: ReadonlySet<string>,
  flags: ReadonlySet<string>,
  now: number,
  options: ChatOptions,
): MessageRow[] {
  const limits: ChatLimits = limitsOf(options);
  return flagged
    .filter((item: FlaggedRow): boolean => ids.has(item.row.id) && !flags.has(item.row.id))
    .filter((item: FlaggedRow): boolean => now - item.at < limits.lifetimeMs)
    .filter((item: FlaggedRow): boolean => !(options.hideCommands && item.row.command))
    .map(
      (item: FlaggedRow): MessageRow => ({ ...item.row, phase: "shown", shownAt: now, phaseAt: now, animate: false }),
    );
}

/**
 * A flagged message of a snapshot joins the flagged list, unless the list has it or the layer hides it as a command.
 * `at` is the local time of the message: its age bounds the release, as for a flag that came live.
 */
function snapshotFlag(
  flagged: FlaggedRow[],
  chat: ActivityChat,
  row: MessageRow,
  at: number,
  options: ChatOptions,
): FlaggedRow[] {
  if (hidden(chat, options) || flagged.some((item: FlaggedRow): boolean => item.row.id === chat.id)) return flagged;
  return addFlagged(flagged, [{ row, at }]);
}

/**
 * A reconnect snapshot. It is the server's truth for its window: a row missing from it was moderated (or expired)
 * while this page was away, and goes without animation. Rows newer than the newest row on screen are added without
 * animation, and nothing in a snapshot is ever live.
 */
function receiveSnapshot(
  state: ChatState,
  events: readonly ActivityEvent[],
  now: number,
  serverOffset: number,
  options: ChatOptions,
  since?: number,
): ChatState {
  const limits: ChatLimits = limitsOf(options);
  const chats: ActivityChat[] = events.filter((event: ActivityEvent): event is ActivityChat => event.kind === "chat");
  const ids = new Set<string>(chats.map((chat: ActivityChat): string => chat.id));
  // The snapshot tells nothing about a row that is not newer than `since`. A producer from before `since` sends
  // none: then a full snapshot has a window that starts at its oldest message.
  const windowStart: number =
    chats.length >= FULL_SNAPSHOT
      ? Math.min(...chats.map((chat: ActivityChat): number => chat.receivedAt))
      : Number.NEGATIVE_INFINITY;
  const outside = (row: ChatRow): boolean =>
    since === undefined ? row.receivedAt < windowStart : row.receivedAt <= since;
  // A snapshot has chat only: it tells nothing about the mark of an alert, so the mark stays.
  const confirmed = (row: ChatRow): boolean =>
    row.alert !== undefined || !active(row) || ids.has(row.id) || outside(row);
  // A message that the snapshot has as flagged never enters. A release that this page missed lets it enter.
  const flags = new Set<string>(
    chats.filter((chat: ActivityChat): boolean => chat.flag !== undefined).map((chat: ActivityChat): string => chat.id),
  );
  const unflagged = (row: ChatRow): boolean => row.alert !== undefined || !flags.has(row.id);
  // Queued and held messages enter at once: the snapshot already holds anything newer.
  const flushed: ChatRow[] = [...state.pending, ...state.held.map((item: HeldRow): ChatRow => item.row)]
    .filter(confirmed)
    .filter(unflagged)
    .map((row: ChatRow): ChatRow => ({ ...row, phase: "shown", shownAt: now, phaseAt: now, animate: false }));
  let rows: ChatRow[] = [
    ...state.rows.filter(confirmed).filter(unflagged),
    ...flushed,
    ...releasedAway(state.flagged, ids, flags, now, options),
  ];
  const known = new Set<string>(rows.map((row: ChatRow): string => row.id));
  let flagged: FlaggedRow[] = state.flagged.filter(
    (item: FlaggedRow): boolean => flags.has(item.row.id) || outside(item.row),
  );
  // The newest chat message on screen. The mark of an alert has the time of its alert, which is not a chat time.
  let newest: number = Number.NEGATIVE_INFINITY;
  for (const row of rows) if (row.alert === undefined && row.receivedAt > newest) newest = row.receivedAt;
  let seq: number = state.seq;
  for (const chat of chats) {
    if (chat.flag !== undefined) {
      flagged = snapshotFlag(
        flagged,
        chat,
        toRow(chat, seq, limits),
        Math.min(now, chat.receivedAt - serverOffset),
        options,
      );
      continue;
    }
    if (chat.receivedAt < newest || known.has(chat.id) || state.removed.has(chat.id) || hidden(chat, options)) continue;
    const shownAt: number = Math.min(now, chat.receivedAt - serverOffset);
    if (now - shownAt >= limits.lifetimeMs) continue;
    seq += 1;
    known.add(chat.id);
    rows.push({ ...toRow(chat, seq, limits), shownAt, phaseAt: now });
  }
  rows = bound(rows, now, limits, false);
  return { ...state, seq, rows, pending: [], held: [], flagged };
}

/**
 * The next chat state. A `reset` and an `unavailable` message start a new epoch with no rows. Every action that
 * changes the state records its `now` as `at`.
 */
export function chatReducer(state: ChatState, action: ChatAction, options: ChatOptions): ChatState {
  if (action.type === "reset") return { ...initialChatState(), epoch: state.epoch + 1, at: state.at };
  const now: number = action.now;
  const next: ChatState = reduce(state, action, options);
  return next === state ? state : { ...next, at: now };
}

function reduce(state: ChatState, action: Exclude<ChatAction, { type: "reset" }>, options: ChatOptions): ChatState {
  const limits: ChatLimits = limitsOf(options);
  if (action.type === "tick") return advance(state, action.now, limits);
  if (action.type === "filter") {
    const filtered: ChatState = action.hideCommands ? dismissCommands(state, action.now) : state;
    return advance(filtered, action.now, limits);
  }
  if (action.type === "platform") {
    const other = (row: ChatRow): boolean => otherPlatform(row, action.platform);
    return advance(dismiss(state, other, action.now), action.now, limits);
  }
  if (action.type === "alert") return advance(receiveAlert(state, action.alert, limits), action.now, limits);
  const { message, now } = action;
  if (message.type === "unavailable") return { ...initialChatState(), epoch: state.epoch + 1 };
  // Other message types (playground frames and the state of the alerts) are not chat. The reader gives the alert
  // that the chat marks as an `alert` action.
  if (message.type !== "snapshot" && message.type !== "event") return state;
  const next: ChatState =
    message.type === "snapshot"
      ? receiveSnapshot(state, message.events, now, action.serverOffset ?? 0, options, message.since)
      : receiveEvent(state, message.event, now, options);
  return advance(next, now, limits);
}

/** The next local time at which a `tick` changes the state, or null when nothing is scheduled. */
export function nextWakeAt(state: ChatState, options: ChatOptions): number | null {
  const limits: ChatLimits = limitsOf(options);
  let wake: number = Number.POSITIVE_INFINITY;
  for (const row of state.rows) {
    if (row.phase === "entering") wake = Math.min(wake, row.phaseAt + limits.enterMs, row.shownAt + limits.lifetimeMs);
    else if (row.phase === "shown") wake = Math.min(wake, row.shownAt + limits.lifetimeMs);
    else if (row.phase === "removed") wake = Math.min(wake, row.phaseAt + limits.removedHoldMs);
    else wake = Math.min(wake, row.phaseAt + limits.leaveMs);
  }
  if (state.pending.length > 0) {
    const due: number = lastPromotion(state.rows) + limits.enterIntervalMs;
    wake = Math.min(wake, Number.isFinite(due) ? due : 0);
  }
  for (const item of state.held) wake = Math.min(wake, item.until);
  return Number.isFinite(wake) ? wake : null;
}

const SAMPLE_TIME = 1_700_000_000_000;

function sample(
  index: number,
  platform: ActivityPlatform,
  user: string,
  text: string,
  extra: Partial<Pick<ActivityChat, "fragments" | "badges">> = {},
): ActivityChat {
  const messageId = `sample-${index}`;
  return {
    kind: "chat",
    id: `${platform}:${messageId}`,
    platform,
    channelId: `sample-${platform}`,
    messageId,
    user: { id: `sample-user-${index}`, displayName: user },
    text,
    fragments: extra.fragments ?? [{ type: "text", text }],
    badges: extra.badges ?? [],
    sentAt: null,
    receivedAt: SAMPLE_TIME + index * 1_000,
    live: false,
  };
}

/** Sample chat for the editor preview: every platform, Unicode, emoji, a Twitch emote, a badge and a command. */
export const SAMPLE_CHAT: readonly ActivityChat[] = [
  sample(1, "twitch", "RustBucket", "Wasteland radio is live. Grab a seat by the fire!", {
    badges: [{ id: "subscriber/12", label: "Subscriber" }],
  }),
  sample(2, "youtube", "Ngozi Okafor", "Greetings from Lagos 👋🏾 the dust storm look is wild"),
  sample(3, "kick", "Zoë_Ünter", "Wer hat noch Wasser übrig? 💧"),
  sample(4, "twitch", "scav_kid", "that boss had no chance Kappa GG", {
    fragments: [
      { type: "text", text: "that boss had no chance " },
      { type: "emote", id: "25", name: "Kappa", url: "https://static-cdn.jtvnw.net/emoticons/v2/25/default/dark/1.0" },
      { type: "text", text: " GG" },
    ],
  }),
  sample(5, "youtube", "ليلى", "مرحبا من القاهرة! البث رائع"),
  sample(6, "kick", "dune_runner", "!jump"),
  sample(7, "twitch", "山田太郎", "こんにちは！ 👩‍🚀🚀 family run: 👨‍👩‍👧‍👦"),
  sample(
    8,
    "youtube",
    "Long Haul Trucker",
    "Okay so I have been driving the convoy route for six hours straight, the radio keeps cutting out, " +
      "the water filter is clogged again, and I still think this is the best stream on the whole frequency. " +
      "Keep the lights on, everyone, and save me a can of beans.",
  ),
  sample(9, "kick", "Mad Maxine", "V8! 🔥🔥🔥"),
];

/**
 * The sample chat as new live messages at the time `now`, for the test deployment. Each call gives new message ids,
 * so a second batch shows again.
 */
export function sampleChatAt(now: number): ActivityChat[] {
  return SAMPLE_CHAT.map((message: ActivityChat, index: number): ActivityChat => {
    const messageId = `test-${now}-${index}`;
    return { ...message, id: `${message.platform}:${messageId}`, messageId, receivedAt: now + index, live: true };
  });
}

/**
 * One sample support event as a new live event at the time `now`, for the test deployment: a gift of five Twitch
 * subscriptions. Each call gives a new ID, so each event shows in the lists of the owner and can play an alert.
 */
export function sampleSupportAt(now: number): ActivitySupport {
  const deliveryId = `test-support-${now}`;
  return {
    kind: "gift",
    id: `twitch:${deliveryId}`,
    platform: "twitch",
    deliveryId,
    sender: { id: "sample-supporter", displayName: "LanternFox" },
    anonymous: false,
    amount: 5,
    currency: null,
    sentAt: now,
    receivedAt: now,
    replay: false,
  };
}
