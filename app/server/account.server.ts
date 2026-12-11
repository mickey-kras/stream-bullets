import { disconnectAllChannels } from "./channels.server";
import { parseStoredLayers } from "../lib/overlay-legacy";
import type { OverlayLayers } from "../lib/overlay-layers";
import { parseStoredLayouts, type OverlayLayouts } from "../lib/overlay-layouts";
import { SYSTEM_USER_ID } from "../lib/system";
import type { AppEnv } from "../env";
import { getOrigin, HttpError } from "./http.server";
import { cleanUpImages, imageStorageKey, IMAGE_KINDS, type ImageKind } from "./images.server";
import { exportNotifications, type NotificationExport } from "./discussion-notifications.server";
import { notifyRoom } from "./live.server";
import { commentExport, commentsSql, type CommentExport, type CommentRow } from "./account-comments.server";
import { exportStreamReports, type StreamReportExport } from "./stream-reports.server";
import { exportTips, type TipConnectionExport, type TipExport } from "./tip-ledger.server";
import {
  listAssistantActions,
  listAssistantGrants,
  type AssistantAction,
  type AssistantGrant,
} from "./assistants.server";

// Bound export memory to one page per query.
export const EXPORT_PAGE_SIZE = 500;

const NOTES =
  "This file contains the personal data StreamBullets holds about your account. " +
  "Sign-in tokens, provider tokens, session secrets, and security key public keys are not included because they are credentials, not profile data. " +
  "Uploaded images are listed by address; download them from those addresses while your account exists. " +
  "Other people's comments and votes are not included; a notification names the comment by its ID only. " +
  "The AI page counter stores only a keyed daily hash of an IP address, which cannot be linked to your account, so it is not included. " +
  "Stream reports hold counts only; the keyed hashes of viewers that count people are not included, as they cannot be linked to an account. " +
  "Tips list the amount, currency, fee, and times; the name and message of each supporter are not included, as they are another person's data.";

interface UserRow {
  id: string;
  name: string;
  email: string;
  email_verified: number;
  email_link_verified: number;
  image: string | null;
  created_at: number;
  updated_at: number;
  avatar_preset: number | null;
  locale: string | null;
  display_prefs: string | null;
  keep_original: string | null;
  first_vote_counted: number;
  first_topic_counted: number;
}

interface StreamerRow {
  id: string;
  handle: string;
  name: string;
  about: string;
  avatar: string | null;
  background: string | null;
  logo: string | null;
  is_official: number;
  handle_changed_at: number | null;
  status: string;
  status_reason: string | null;
  status_changed_at: number | null;
  support_visible: number;
  support_card: number;
}

interface OverlayRow {
  air: string;
  preview: string;
  position: string;
  size: string;
  instant: number;
  show_results: number;
  message: string;
  message_style: string;
  message_hide_s: number;
  layers: string;
  layouts: string;
  updated_at: number;
}

interface EventRow extends PagedRow {
  id: string;
  series_id: string | null;
  title: string;
  notes: string;
  starts_at: number;
  duration_min: number;
  platform: string;
  url: string;
  status: string;
  vod_url: string | null;
  repeat_days: number;
  repeat_until: number | null;
  tz: string;
  topics: string;
  created_at: number;
  updated_at: number;
}

interface CardRow extends PagedRow {
  position: number;
  icon: string | null;
  title: string;
  body: string;
  button_label: string | null;
  button_target: string | null;
}

interface LinkRow extends PagedRow {
  position: number;
  kind: string;
  label: string | null;
  url: string;
}

interface MashTapRow extends PagedRow {
  entry_id: string;
  entry_title: string;
  handle: string;
  side: number;
  option: string | null;
  taps: number;
  assisted_taps: number;
}

interface PasskeyRow extends PagedRow {
  name: string | null;
  device_type: string;
  backed_up: number;
  transports: string | null;
  aaguid: string | null;
  created_at: number | null;
}

interface PageModerationRow extends PagedRow {
  action: string;
  reason: string;
  created_at: number;
}

interface ActionTakenRow extends PagedRow {
  target_kind: string;
  target_id: string;
  action: string;
  reason: string;
  created_at: number;
}

interface ApplicationRow {
  links: string;
  note: string;
  status: string;
  created_at: number;
  updated_at: number;
  reviewed_at: number | null;
}

interface PagedRow {
  row_cursor: number;
}

interface ProviderRow extends PagedRow {
  provider_id: string;
  account_id: string;
  created_at: number;
  updated_at: number;
}

interface SessionRow extends PagedRow {
  created_at: number;
  expires_at: number;
  ip_address: string | null;
  user_agent: string | null;
  admin_verified_at: number | null;
}

interface EntryRow extends PagedRow {
  id: string;
  handle: string;
  kind: string;
  title: string;
  body: string;
  category: string;
  options: string;
  created_at: number;
  ends_at: number | null;
  revealed: number;
}

interface ReactionRow extends PagedRow {
  entry_id: string;
  entry_title: string;
  handle: string;
  value: number;
}

interface VoteRow extends PagedRow {
  entry_id: string;
  entry_title: string;
  handle: string;
  choice: number;
  option: string | null;
  voted_at: number | null;
}

interface LikeRow extends PagedRow {
  comment_id: string;
  entry_id: string;
  entry_title: string;
  handle: string;
}

interface LegacyVoteRow extends PagedRow {
  poll_id: string;
  choice: number;
}

interface LegacyReactionRow extends PagedRow {
  poll_id: string;
  value: number;
}

interface LegacyCommentRow extends PagedRow {
  id: string;
  poll_id: string;
  text: string;
  created_at: number;
}

export interface ImageRecord {
  kind: ImageKind;
  url: string;
  contentType: string | null;
  bytes: number;
  uploadedAt: string;
}

interface SignupAcceptanceRecord {
  accepted_at: number;
  minimum_age: number;
  terms_version: string;
  privacy_version: string;
}

export interface AccountExport {
  signupAcceptance: SignupAcceptanceRecord | null;
  exportedAt: string;
  notes: string;
  account: {
    id: string;
    name: string;
    email: string;
    emailVerified: boolean;
    emailLinkVerified: boolean;
    image: string | null;
    avatarPreset: number | null;
    locale: string | null;
    displayPreferences: unknown;
    keepOriginal: unknown;
    conversionMilestones: { firstVote: boolean; firstTopic: boolean };
    createdAt: string;
    updatedAt: string;
  };
  signInMethods: { providerId: string; accountId: string; createdAt: string; updatedAt: string }[];
  activeSessions: {
    createdAt: string;
    expiresAt: string;
    ipAddress: string | null;
    userAgent: string | null;
    adminVerifiedAt: string | null;
  }[];
  securityKeys: {
    name: string | null;
    deviceType: string;
    backedUp: boolean;
    transports: string | null;
    aaguid: string | null;
    createdAt: string | null;
  }[];
  /** Channels connected to the page for its activity feed. Their tokens are credentials and stay out. */
  channelConnections: {
    platform: string;
    channelId: string;
    displayName: string;
    scopes: string[];
    status: string;
    connectedAt: string;
    lastEventAt: string | null;
  }[];
  streamerPage: {
    handle: string;
    name: string;
    about: string;
    url: string;
    logo: string | null;
    background: string | null;
    isOfficial: boolean;
    handleChangedAt: string | null;
    status: string;
    statusReason: string | null;
    statusChangedAt: string | null;
    showSupportLinks: boolean;
    supportCard: boolean;
    moderation: { action: string; reason: string; createdAt: string }[];
    scheduledStreams: {
      id: string;
      seriesId: string | null;
      title: string;
      notes: string;
      startsAt: string;
      durationMinutes: number;
      platform: string;
      url: string;
      status: string;
      replayUrl: string | null;
      repeatDays: number;
      repeatUntil: string | null;
      timeZone: string;
      linkedTopicIds: string[];
      createdAt: string;
      updatedAt: string;
    }[];
    communityCards: {
      position: number;
      icon: string | null;
      title: string;
      body: string;
      buttonLabel: string | null;
      buttonTarget: string | null;
    }[];
    supportLinks: { position: number; kind: string; label: string | null; url: string }[];
    overlay: {
      onAir: unknown;
      preview: unknown;
      position: string;
      size: string;
      instant: boolean;
      showResults: boolean;
      message: string;
      messageStyle: string;
      /** Seconds after which the message banner hides. 0: it stays. */
      messageHideAfter: number;
      layers: OverlayLayers;
      layouts: OverlayLayouts;
      updatedAt: string;
    } | null;
    // The stream reports of the page: counts only, with no names, platform user IDs, or person keys.
    streamReports: StreamReportExport[];
    // The tip services of the page: never the URL key, its hash, or the secret.
    tipConnections: TipConnectionExport[];
    // The tip ledger of the page: amounts in micros, with no supporter names or messages.
    tips: TipExport[];
    // The chatbot commands and timers of the page (docs/chat-bot.md), as stored.
    chatBot: { settings: unknown; updatedAt: string } | null;
  } | null;
  /** Claude and ChatGPT grants (docs/assistant-integration.md). Their tokens are credentials and stay out. */
  assistantGrants: { assistant: string; clientId: string; scopes: string[]; connectedAt: string }[];
  assistantActions: AssistantAction[];
  streamerApplication: {
    links: string[];
    note: string;
    status: string;
    createdAt: string;
    updatedAt: string;
    reviewedAt: string | null;
  } | null;
  /** Page blocks of this account (without the private reason of the owner) and a site-wide restriction. */
  moderation: {
    restriction: { reason: string; createdAt: string } | null;
    pageBlocks: { streamerHandle: string; createdAt: string }[];
  };
  entries: {
    id: string;
    streamerHandle: string;
    kind: string;
    title: string;
    body: string;
    category: string;
    options: string[];
    createdAt: string;
    endsAt: string | null;
    revealed: boolean;
    url: string;
  }[];
  comments: CommentExport[];
  reactions: { entryId: string; entryTitle: string; streamerHandle: string; reaction: "like" | "dislike" }[];
  // `votedAt`: the time of the latest vote write. It is null after the hourly task removes it, 7 days after the
  // vote, and for a vote from before migration 0052.
  votes: {
    entryId: string;
    entryTitle: string;
    streamerHandle: string;
    choice: number;
    option: string | null;
    votedAt: string | null;
  }[];
  commentLikes: { commentId: string; entryId: string; entryTitle: string; streamerHandle: string }[];
  mashBattleTaps: {
    entryId: string;
    entryTitle: string;
    streamerHandle: string;
    side: number;
    option: string | null;
    taps: number;
    assistedTaps: number;
  }[];
  // Admin accounts only: the moderation and security actions this account took.
  moderationActions: { targetKind: string; targetId: string; action: string; reason: string; createdAt: string }[];
  reports: {
    targetKind: string;
    targetId: string;
    reason: string;
    details: string;
    status: string;
    createdAt: string;
    resolvedAt: string | null;
  }[];
  images: ImageRecord[];
  notifications: NotificationExport;
  legacyPolls: {
    votes: { pollId: string; choice: number }[];
    reactions: { pollId: string; value: number }[];
    comments: { id: string; pollId: string; text: string; createdAt: string }[];
  };
}

export const DELETED_AUTHOR_SNAPSHOT = "[Removed: the author deleted their account.]";

interface ReportRow extends PagedRow {
  target_kind: string;
  target_id: string;
  reason: string;
  details: string;
  status: string;
  created_at: number;
  resolved_at: number | null;
}

function iso(value: number): string {
  return new Date(value).toISOString();
}

function optionalIso(value: number | null): string | null {
  return value === null ? null : iso(value);
}

// Reads every row for one user in rowid order, one bounded page per query.
async function readAll<T extends PagedRow>(env: AppEnv, sql: string, userId: string): Promise<T[]> {
  const rows: T[] = [];
  let cursor = 0;
  for (;;) {
    const { results } = await env.DB.prepare(sql).bind(userId, cursor, EXPORT_PAGE_SIZE).all<T>();
    rows.push(...results);
    const last = results.at(-1);
    if (!last || results.length < EXPORT_PAGE_SIZE) return rows;
    cursor = last.row_cursor;
  }
}

async function imageRecords(env: AppEnv, userId: string, origin: string): Promise<ImageRecord[]> {
  const records: ImageRecord[] = [];
  for (const kind of IMAGE_KINDS) {
    const key = await imageStorageKey(env, userId, kind);
    const object = await env.IMAGES.head(key);
    if (object) {
      records.push({
        kind,
        url: `${origin}/images/${kind}/${encodeURIComponent(userId)}`,
        contentType: object.httpMetadata?.contentType ?? null,
        bytes: object.size,
        uploadedAt: object.uploaded.toISOString(),
      });
    }
  }
  return records;
}

const entryJoin = "JOIN entries e ON e.id=x.entry_id JOIN streamers s ON s.id=e.streamer_id";
const page = "x.rowid>?2 ORDER BY x.rowid LIMIT ?3";

// Reads the paged history tables for one account.
async function readHistory(env: AppEnv, userId: string, now: number) {
  const providers = await readAll<ProviderRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.provider_id,x.account_id,x.created_at,x.updated_at FROM account x WHERE x.user_id=?1 AND ${page}`,
    userId,
  );
  const sessions = (
    await readAll<SessionRow>(
      env,
      `SELECT x.rowid AS row_cursor,x.created_at,x.expires_at,x.ip_address,x.user_agent,x.admin_verified_at FROM session x WHERE x.user_id=?1 AND ${page}`,
      userId,
    )
  ).filter((row: SessionRow): boolean => row.expires_at > now);
  const entries = await readAll<EntryRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.id,s.handle,x.kind,x.title,x.body,x.category,COALESCE(x.binary_labels,x.options) AS options,x.created_at,x.ends_at,x.revealed
      FROM entries x JOIN streamers s ON s.id=x.streamer_id WHERE x.author_id=?1 AND ${page}`,
    userId,
  );
  const comments = await readAll<CommentRow>(env, commentsSql(entryJoin, page), userId);
  const reactions = await readAll<ReactionRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.entry_id,e.title AS entry_title,s.handle,x.value
      FROM entry_reactions x ${entryJoin} WHERE x.user_id=?1 AND ${page}`,
    userId,
  );
  const votes = await readAll<VoteRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.entry_id,e.title AS entry_title,s.handle,x.choice,
        json_extract(COALESCE(e.binary_labels,e.options),'$['||x.choice||']') AS option,x.voted_at
      FROM entry_votes x ${entryJoin} WHERE x.user_id=?1 AND ${page}`,
    userId,
  );
  const likes = await readAll<LikeRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.comment_id,c.entry_id,e.title AS entry_title,s.handle
      FROM comment_likes x JOIN entry_comments c ON c.id=x.comment_id JOIN entries e ON e.id=c.entry_id
      JOIN streamers s ON s.id=e.streamer_id WHERE x.user_id=?1 AND ${page}`,
    userId,
  );
  const reports = await readAll<ReportRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.target_kind,x.target_id,x.reason,x.details,x.status,x.created_at,x.resolved_at
      FROM content_reports x WHERE x.reporter_id=?1 AND ${page}`,
    userId,
  );
  const legacyVotes = await readAll<LegacyVoteRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.poll_id,x.choice FROM poll_votes x WHERE x.user_id=?1 AND ${page}`,
    userId,
  );
  const legacyReactions = await readAll<LegacyReactionRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.poll_id,x.value FROM poll_reactions x WHERE x.user_id=?1 AND ${page}`,
    userId,
  );
  const legacyComments = await readAll<LegacyCommentRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.id,x.poll_id,x.text,x.created_at FROM poll_comments x WHERE x.user_id=?1 AND ${page}`,
    userId,
  );
  const mashTaps = await readAll<MashTapRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.entry_id,e.title AS entry_title,s.handle,x.side,
        json_extract(e.options,'$['||x.side||']') AS option,x.taps,x.assisted_taps
      FROM mash_taps x ${entryJoin} WHERE x.user_id=?1 AND ${page}`,
    userId,
  );
  const passkeys = await readAll<PasskeyRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.name,x.device_type,x.backed_up,x.transports,x.aaguid,x.created_at
      FROM passkey x WHERE x.user_id=?1 AND ${page}`,
    userId,
  );
  const actionsTaken = await readAll<ActionTakenRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.target_kind,x.target_id,x.action,x.reason,x.created_at
      FROM moderation_actions x WHERE x.actor_id=?1 AND ${page}`,
    userId,
  );
  // Streamer-page data follows.
  const ownPage = "JOIN streamers s ON s.id=x.streamer_id WHERE s.owner_id=?1";
  const events = await readAll<EventRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.id,x.series_id,x.title,x.notes,x.starts_at,x.duration_min,x.platform,x.url,
        x.status,x.vod_url,x.repeat_days,x.repeat_until,x.tz,x.created_at,x.updated_at,
        (SELECT json_group_array(t.entry_id) FROM stream_event_topics t WHERE t.event_id=x.id) AS topics
      FROM stream_events x ${ownPage} AND ${page}`,
    userId,
  );
  const cards = await readAll<CardRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.position,x.icon,x.title,x.body,x.button_label,x.button_target
      FROM community_cards x ${ownPage} AND ${page}`,
    userId,
  );
  const links = await readAll<LinkRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.position,x.kind,x.label,x.url FROM streamer_links x ${ownPage} AND ${page}`,
    userId,
  );
  // Export the owner-visible reason, not internal admin notes or identity. The owner's own chat moderation
  // (chat-moderation.server.ts) is in the actions that the owner took, not here.
  const pageModeration = await readAll<PageModerationRow>(
    env,
    `SELECT x.rowid AS row_cursor,x.action,x.reason,x.created_at
      FROM moderation_actions x ${ownPage} AND x.target_kind='streamer'
        AND x.action NOT IN ('chat_delete','chat_timeout','chat_ban') AND ${page}`,
    userId,
  );
  return {
    providers,
    sessions,
    entries,
    comments,
    reactions,
    votes,
    likes,
    reports,
    legacyVotes,
    legacyReactions,
    legacyComments,
    mashTaps,
    passkeys,
    actionsTaken,
    events,
    cards,
    links,
    pageModeration,
  };
}

type History = Awaited<ReturnType<typeof readHistory>>;

function parseJson(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function pageExport(
  streamer: StreamerRow,
  overlay: OverlayRow | undefined,
  history: History,
  origin: string,
): Omit<NonNullable<AccountExport["streamerPage"]>, "streamReports" | "tipConnections" | "tips" | "chatBot"> {
  return {
    handle: streamer.handle,
    name: streamer.name,
    about: streamer.about,
    url: `${origin}/@${streamer.handle}`,
    logo: streamer.logo ? `${origin}${streamer.logo}` : null,
    background: streamer.background ? `${origin}${streamer.background}` : null,
    isOfficial: streamer.is_official === 1,
    handleChangedAt: optionalIso(streamer.handle_changed_at),
    status: streamer.status,
    statusReason: streamer.status_reason,
    statusChangedAt: optionalIso(streamer.status_changed_at),
    showSupportLinks: streamer.support_visible === 1,
    supportCard: streamer.support_card === 1,
    moderation: history.pageModeration.map((row: PageModerationRow) => ({
      action: row.action,
      reason: row.reason,
      createdAt: iso(row.created_at),
    })),
    scheduledStreams: history.events.map((row: EventRow) => ({
      id: row.id,
      seriesId: row.series_id,
      title: row.title,
      notes: row.notes,
      startsAt: iso(row.starts_at),
      durationMinutes: row.duration_min,
      platform: row.platform,
      url: row.url,
      status: row.status,
      replayUrl: row.vod_url,
      repeatDays: row.repeat_days,
      repeatUntil: optionalIso(row.repeat_until),
      timeZone: row.tz,
      linkedTopicIds: JSON.parse(row.topics) as string[],
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
    communityCards: history.cards.map((row: CardRow) => ({
      position: row.position,
      icon: row.icon,
      title: row.title,
      body: row.body,
      buttonLabel: row.button_label,
      buttonTarget: row.button_target,
    })),
    supportLinks: history.links.map((row: LinkRow) => ({
      position: row.position,
      kind: row.kind,
      label: row.label,
      url: row.url,
    })),
    overlay: overlay
      ? {
          onAir: parseJson(overlay.air),
          preview: parseJson(overlay.preview),
          position: overlay.position,
          size: overlay.size,
          instant: overlay.instant === 1,
          showResults: overlay.show_results === 1,
          message: overlay.message,
          messageStyle: overlay.message_style,
          messageHideAfter: overlay.message_hide_s,
          layers: parseStoredLayers(overlay.layers),
          layouts: parseStoredLayouts(overlay.layouts),
          updatedAt: iso(overlay.updated_at),
        }
      : null,
  };
}

// Export account data, excluding credentials and other users' data.
/** The profile part of the export. */
function accountProfile(account: UserRow): AccountExport["account"] {
  return {
    id: account.id,
    name: account.name,
    email: account.email,
    emailVerified: account.email_verified === 1,
    emailLinkVerified: account.email_link_verified === 1,
    image: account.image,
    avatarPreset: account.avatar_preset,
    locale: account.locale,
    displayPreferences: parseJson(account.display_prefs),
    keepOriginal: parseJson(account.keep_original),
    conversionMilestones: {
      firstVote: account.first_vote_counted === 1,
      firstTopic: account.first_topic_counted === 1,
    },
    createdAt: iso(account.created_at),
    updatedAt: iso(account.updated_at),
  };
}

async function exportChatBot(
  env: AppEnv,
  streamerId: string,
): Promise<{ settings: unknown; updatedAt: string } | null> {
  const row = await env.DB.prepare("SELECT settings, updated_at FROM chat_bot_settings WHERE streamer_id=?")
    .bind(streamerId)
    .first<{ settings: string; updated_at: number }>();
  return row ? { settings: JSON.parse(row.settings) as unknown, updatedAt: iso(row.updated_at) } : null;
}

/** Channels connected to the user's page. Their tokens are credentials and stay out of the export. */
async function exportChannels(env: AppEnv, userId: string): Promise<AccountExport["channelConnections"]> {
  const { results } = await env.DB.prepare(
    `SELECT c.platform,c.external_id,c.display_name,c.scopes,c.status,c.created_at,c.last_event_at
      FROM channel_connections c JOIN streamers s ON s.id=c.streamer_id WHERE s.owner_id=? ORDER BY c.created_at`,
  )
    .bind(userId)
    .all<{
      platform: string;
      external_id: string;
      display_name: string;
      scopes: string;
      status: string;
      created_at: number;
      last_event_at: number | null;
    }>();
  return results.map((row) => ({
    platform: row.platform,
    channelId: row.external_id,
    displayName: row.display_name,
    scopes: row.scopes.split(" ").filter(Boolean),
    status: row.status,
    connectedAt: iso(row.created_at),
    lastEventAt: optionalIso(row.last_event_at),
  }));
}

// The page blocks and the restriction of the account (docs/moderation.md).
async function exportModeration(env: AppEnv, userId: string): Promise<AccountExport["moderation"]> {
  const [restriction, blocks] = await env.DB.batch([
    env.DB.prepare("SELECT reason, created_at FROM account_restrictions WHERE user_id=?").bind(userId),
    env.DB.prepare(
      "SELECT s.handle, b.created_at FROM page_blocks b JOIN streamers s ON s.id=b.streamer_id WHERE b.user_id=? ORDER BY b.created_at",
    ).bind(userId),
  ]);
  const row = restriction.results[0] as { reason: string; created_at: number } | undefined;
  return {
    restriction: row ? { reason: row.reason, createdAt: iso(row.created_at) } : null,
    pageBlocks: (blocks.results as { handle: string; created_at: number }[]).map((block) => ({
      streamerHandle: block.handle,
      createdAt: iso(block.created_at),
    })),
  };
}

export async function exportAccount(env: AppEnv, userId: string): Promise<AccountExport> {
  const origin = getOrigin(env);
  const now = Date.now();
  const [userResult, streamerResult, applicationResult, overlayResult] = await env.DB.batch([
    env.DB.prepare(
      "SELECT id,name,email,email_verified,email_link_verified,image,avatar_preset,locale,display_prefs,keep_original,first_vote_counted,first_topic_counted,created_at,updated_at FROM user WHERE id=?",
    ).bind(userId),
    env.DB.prepare(
      `SELECT id,handle,name,about,avatar,background,logo,is_official,handle_changed_at,status,status_reason,
        status_changed_at,support_visible,support_card FROM streamers WHERE owner_id=?`,
    ).bind(userId),
    env.DB.prepare(
      "SELECT links,note,status,created_at,updated_at,reviewed_at FROM streamer_applications WHERE user_id=?",
    ).bind(userId),
    env.DB.prepare(
      `SELECT o.air,o.preview,o.position,o.size,o.instant,o.show_results,o.message,o.message_style,
        o.message_hide_s,o.layers,o.layouts,o.updated_at
        FROM overlay_state o JOIN streamers s ON s.id=o.streamer_id WHERE s.owner_id=?`,
    ).bind(userId),
  ]);
  const account = userResult.results[0] as UserRow | undefined;
  if (!account) throw new HttpError(404, "Account not found.");
  const streamer = streamerResult.results[0] as StreamerRow | undefined;
  const application = applicationResult.results[0] as ApplicationRow | undefined;
  const overlay = overlayResult.results[0] as OverlayRow | undefined;

  const history = await readHistory(env, userId, now);

  const signupAcceptance = await env.DB.prepare(
    "SELECT accepted_at,minimum_age,terms_version,privacy_version FROM signup_acceptance WHERE user_id=?",
  )
    .bind(userId)
    .first<SignupAcceptanceRecord>();

  return {
    signupAcceptance,
    exportedAt: iso(now),
    notes: NOTES,
    account: accountProfile(account),
    signInMethods: history.providers.map((row: ProviderRow) => ({
      providerId: row.provider_id,
      accountId: row.account_id,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
    activeSessions: history.sessions.map((row: SessionRow) => ({
      createdAt: iso(row.created_at),
      expiresAt: iso(row.expires_at),
      ipAddress: row.ip_address,
      userAgent: row.user_agent,
      adminVerifiedAt: optionalIso(row.admin_verified_at),
    })),
    securityKeys: history.passkeys.map((row: PasskeyRow) => ({
      name: row.name,
      deviceType: row.device_type,
      backedUp: row.backed_up === 1,
      transports: row.transports,
      aaguid: row.aaguid,
      createdAt: optionalIso(row.created_at),
    })),
    channelConnections: await exportChannels(env, userId),
    streamerPage: streamer
      ? {
          ...pageExport(streamer, overlay, history, origin),
          streamReports: await exportStreamReports(env, streamer.id),
          ...(await exportTips(env, streamer.id, EXPORT_PAGE_SIZE)),
          chatBot: await exportChatBot(env, streamer.id),
        }
      : null,
    assistantGrants: (await listAssistantGrants(env, userId)).map((grant: AssistantGrant) => ({
      assistant: grant.assistant,
      clientId: grant.clientId,
      scopes: grant.scopes,
      connectedAt: iso(grant.connectedAt),
    })),
    assistantActions: await listAssistantActions(env, userId, EXPORT_PAGE_SIZE),
    streamerApplication: application
      ? {
          links: JSON.parse(application.links) as string[],
          note: application.note,
          status: application.status,
          createdAt: iso(application.created_at),
          updatedAt: iso(application.updated_at),
          reviewedAt: optionalIso(application.reviewed_at),
        }
      : null,
    moderation: await exportModeration(env, userId),
    entries: history.entries.map((row: EntryRow) => ({
      id: row.id,
      streamerHandle: row.handle,
      kind: row.kind,
      title: row.title,
      body: row.body,
      category: row.category,
      options: JSON.parse(row.options) as string[],
      createdAt: iso(row.created_at),
      endsAt: optionalIso(row.ends_at),
      revealed: row.revealed === 1,
      url: `${origin}/@${row.handle}`,
    })),
    comments: history.comments.map(commentExport),
    reactions: history.reactions.map((row: ReactionRow) => ({
      entryId: row.entry_id,
      entryTitle: row.entry_title,
      streamerHandle: row.handle,
      reaction: row.value === 1 ? ("like" as const) : ("dislike" as const),
    })),
    votes: history.votes.map((row: VoteRow) => ({
      entryId: row.entry_id,
      entryTitle: row.entry_title,
      streamerHandle: row.handle,
      choice: row.choice,
      option: row.option,
      votedAt: optionalIso(row.voted_at),
    })),
    commentLikes: history.likes.map((row: LikeRow) => ({
      commentId: row.comment_id,
      entryId: row.entry_id,
      entryTitle: row.entry_title,
      streamerHandle: row.handle,
    })),
    reports: history.reports.map((row: ReportRow) => ({
      targetKind: row.target_kind,
      targetId: row.target_id,
      reason: row.reason,
      details: row.details,
      status: row.status,
      createdAt: iso(row.created_at),
      resolvedAt: optionalIso(row.resolved_at),
    })),
    mashBattleTaps: history.mashTaps.map((row: MashTapRow) => ({
      entryId: row.entry_id,
      entryTitle: row.entry_title,
      streamerHandle: row.handle,
      side: row.side,
      option: row.option,
      taps: row.taps,
      assistedTaps: row.assisted_taps,
    })),
    moderationActions: history.actionsTaken.map((row: ActionTakenRow) => ({
      targetKind: row.target_kind,
      targetId: row.target_id,
      action: row.action,
      reason: row.reason,
      createdAt: iso(row.created_at),
    })),
    images: await imageRecords(env, userId, origin),
    notifications: await exportNotifications(env, userId),
    legacyPolls: {
      votes: history.legacyVotes.map((row: LegacyVoteRow) => ({ pollId: row.poll_id, choice: row.choice })),
      reactions: history.legacyReactions.map((row: LegacyReactionRow) => ({ pollId: row.poll_id, value: row.value })),
      comments: history.legacyComments.map((row: LegacyCommentRow) => ({
        id: row.id,
        pollId: row.poll_id,
        text: row.text,
        createdAt: iso(row.created_at),
      })),
    },
  };
}

// Other pages whose public counts/lists change on account deletion.
const touchedStreamers = `
  SELECT e.streamer_id FROM entries e WHERE e.author_id=?1
  UNION SELECT e.streamer_id FROM entry_votes v JOIN entries e ON e.id=v.entry_id WHERE v.user_id=?1
  UNION SELECT e.streamer_id FROM entry_reactions r JOIN entries e ON e.id=r.entry_id WHERE r.user_id=?1
  UNION SELECT e.streamer_id FROM entry_comments c JOIN entries e ON e.id=c.entry_id WHERE c.author_id=?1
  UNION SELECT e.streamer_id FROM comment_likes l JOIN entry_comments c ON c.id=l.comment_id
    JOIN entries e ON e.id=c.entry_id WHERE l.user_id=?1`;
// D1 permits five compound SELECT terms; split further sources.
const touchedStreamersMore = `
  SELECT e.streamer_id FROM mash_taps m JOIN entries e ON e.id=m.entry_id WHERE m.user_id=?1`;
// Verification rows of the account, by exact identifier, exact token value, or exact JSON user field.
const ownedVerificationRows = `
  identifier IN (?1,(SELECT email FROM user WHERE id=?1))
  OR identifier IN (SELECT 'admin-webauthn:stepup:'||id FROM session WHERE user_id=?1)
  OR identifier IN (SELECT 'admin-webauthn:register:'||id FROM session WHERE user_id=?1)
  OR (value=?1 AND (identifier LIKE 'reset-password:%' OR identifier LIKE 'delete-account-%'))
  OR CASE WHEN json_valid(value)
    THEN json_extract(value,'$.userId')=?1 OR json_extract(value,'$.link.userId')=?1
    ELSE 0 END`;

// Delete the account and owned data in one D1 batch. Cascades remove sessions, links, keys, page data,
// content, votes, reactions, taps, and applications. Other authors' replies become top-level; empty
// placeholders disappear. Preserve moderation target IDs; clear deleted admin actors. After commit, remove
// images and refresh rooms.
export async function deleteAccount(env: AppEnv, userId: string): Promise<void> {
  if (userId === SYSTEM_USER_ID) throw new HttpError(403, "The system principal cannot be deleted.");
  // Provider grants and subscriptions do not cascade: end them first, best effort and bounded in time.
  const own = await env.DB.prepare("SELECT id FROM streamers WHERE owner_id=?").bind(userId).all<{ id: string }>();
  for (const page of own.results) await disconnectAllChannels(env, page.id);
  const statement = (sql: string): D1PreparedStatement => env.DB.prepare(sql).bind(userId);
  const results = await env.DB.batch([
    statement("SELECT id FROM streamers WHERE owner_id=?1"),
    statement(
      `UPDATE streamers SET revision=revision+1 WHERE owner_id<>?1 AND (id IN (${touchedStreamers}) OR id IN (${touchedStreamersMore})) RETURNING id`,
    ),
    statement(
      "UPDATE entry_comments SET parent_id=NULL WHERE author_id<>?1 AND parent_id IN (SELECT id FROM entry_comments WHERE author_id=?1)",
    ),
    statement(
      `DELETE FROM entry_comments WHERE author_id<>?1 AND removed_at IS NOT NULL
        AND id IN (SELECT parent_id FROM entry_comments WHERE author_id=?1)
        AND NOT EXISTS(SELECT 1 FROM entry_comments r WHERE r.parent_id=entry_comments.id AND r.author_id<>?1)`,
    ),
    statement("UPDATE streamers SET status_changed_by=NULL WHERE status_changed_by=?1"),
    statement("DELETE FROM app_rate_limits WHERE key IN ('write:'||?1,'content:'||?1)"),
    statement(`DELETE FROM verification WHERE ${ownedVerificationRows}`),
    // Delete authored reports. Retain reports about deleted content but erase copied text.
    statement("DELETE FROM content_reports WHERE reporter_id=?1"),
    statement(
      `UPDATE content_reports SET snapshot='${DELETED_AUTHOR_SNAPSHOT}'
        WHERE target_author_id=?1`,
    ),
    statement("DELETE FROM poll_votes WHERE user_id=?1"),
    statement("DELETE FROM poll_reactions WHERE user_id=?1"),
    statement("DELETE FROM poll_comments WHERE user_id=?1"),
    // The image prefixes go with the account: a failed R2 delete below stays recorded for the hourly retry.
    env.DB.prepare(
      "INSERT OR IGNORE INTO image_cleanup (owner_id,kind,created_at) SELECT ?1, value, ?2 FROM json_each(?3)",
    ).bind(userId, Date.now(), JSON.stringify(IMAGE_KINDS)),
    statement("DELETE FROM user WHERE id=?1 RETURNING id"),
  ]);
  if (results.at(-1)?.results.length !== 1) throw new HttpError(404, "Account not found.");
  // Deletion already committed: a failed delete logs and leaves its row for `retryImageCleanup`.
  await cleanUpImages(env, userId);
  const streamerIds = [...results[0].results, ...results[1].results].map(
    (row: unknown): string => (row as { id: string }).id,
  );
  for (const id of streamerIds) notifyRoom(env, id);
}
