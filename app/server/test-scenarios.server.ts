import type { AppEnv } from "../env";
import type { ActivityPlatform } from "../lib/activity";
import { expandSeries, SERIES_HORIZON_MS } from "../lib/schedule";
import {
  sessionReportSchema,
  type PlatformSummary,
  type SessionReport,
  type SessionTimeline,
  type SupportSummary,
} from "../lib/stream-report";
import { BUCKET_MS, type SessionPlatform } from "../lib/stream-session";
import { OFFICIAL_BOARD_ID } from "../lib/system";
import { localDateOf, weekdayOf } from "../lib/zoned";
import { REMOVED_COMMENT_TEXT } from "./comments.server";
import { fixtureId, testAccountId, type TestAccount } from "./test-accounts";

/**
 * The feature scenarios of `test_host` and of the official Ideas board (docs/test-environment.md#feature-fixtures).
 * `other_host` has none of them, so it shows the empty states. All identifiers are fixed: a second seed adds only the
 * missing rows.
 */

const MINUTE_MS = 60_000;
const HOUR_MS: number = 60 * MINUTE_MS;
const DAY_MS: number = 24 * HOUR_MS;
const PAGE: string = fixtureId(1);

type Row = Readonly<Record<string, string | number | null>>;

// Table and column names are constants of this module, never input.
function insert(env: AppEnv, table: string, row: Row): D1PreparedStatement {
  const columns: string[] = Object.keys(row);
  return env.DB.prepare(
    `INSERT OR IGNORE INTO ${table}(${columns.join(",")}) VALUES(${columns.map((): string => "?").join(",")})`,
  ).bind(...Object.values(row));
}

// The fixed identifiers of the rows that other rows refer to.
const TOPIC: string = fixtureId(1001);
const ANSWERED: string = fixtureId(1002);
const EDITED: string = fixtureId(1003);
const REMOVED: string = fixtureId(1004);
const SPAM: string = fixtureId(1006);
const ENDED_POLL: string = fixtureId(1012);
const LIVE_EVENT: string = fixtureId(1030);
const PAST_EVENT: string = fixtureId(1034);
const SERIES: string = fixtureId(1040);
const SPAM_TEXT = "Cheap followers for your channel: https://example.test/followers";
const VOD_URL = "https://example.test/videos/weekly-stream";

function pageScenarios(env: AppEnv): D1PreparedStatement[] {
  const card = (position: number, values: Row): D1PreparedStatement =>
    insert(env, "community_cards", { id: fixtureId(1050 + position), streamer_id: PAGE, position, ...values });
  const link = (position: number, kind: string, label: string | null, url: string): D1PreparedStatement =>
    insert(env, "streamer_links", { id: fixtureId(1060 + position), streamer_id: PAGE, position, kind, label, url });
  return [
    card(0, {
      icon: "chat",
      title: "Suggest a topic",
      body: "Tell us what to discuss on the next stream.",
      button_label: "Open topics",
      button_target: "tab:topics",
    }),
    card(1, {
      icon: "discord",
      title: "Join the community",
      body: "Meet other viewers between streams.",
      button_label: "Open the site",
      button_target: "https://example.test/community",
    }),
    card(2, {
      icon: "megaphone",
      title: "House rules",
      body: "Be kind. Stay on topic.",
      button_label: null,
      button_target: null,
    }),
    link(0, "patreon", null, "https://www.patreon.com/"),
    link(1, "other", "Synthetic tips", "https://example.test/tips"),
  ];
}

function scenarioTopic(env: AppEnv, now: number): D1PreparedStatement {
  return insert(env, "entries", {
    id: TOPIC,
    streamer_id: PAGE,
    author_id: testAccountId("other_viewer"),
    kind: "topic",
    title: "How do you plan a stream week?",
    body: "Which days work best, and how long is each stream?",
    category: "Creative",
    options: "[]",
    created_at: now - 8 * DAY_MS,
  });
}

function discussionScenarios(env: AppEnv, now: number): D1PreparedStatement[] {
  const comment = (id: string, author: TestAccount, text: string, age: number, values: Row = {}): D1PreparedStatement =>
    insert(env, "entry_comments", {
      id,
      entry_id: TOPIC,
      author_id: testAccountId(author),
      text,
      created_at: now - age,
      ...values,
    });
  const range: string = fixtureId(1070);
  const answeredAt: number = now - 7 * DAY_MS + 30 * MINUTE_MS;
  return [
    comment(ANSWERED, "viewer", "Which day do you like most?", 8 * DAY_MS - HOUR_MS),
    comment(EDITED, "other_viewer", "I like streams of two hours.", 6 * DAY_MS, { edited_at: now - 5 * DAY_MS }),
    comment(REMOVED, "approved", REMOVED_COMMENT_TEXT, 4 * DAY_MS, { removed_at: now - 3 * DAY_MS }),
    comment(fixtureId(1005), "viewer", "A reply to a removed comment.", 4 * DAY_MS - HOUR_MS, { parent_id: REMOVED }),
    comment(SPAM, "approved", SPAM_TEXT, 2 * DAY_MS),
    comment(fixtureId(1007), "viewer", "Do you plan a charity stream this year?", DAY_MS),
    ...(["viewer", "owner", "approved"] as const).map(
      (account): D1PreparedStatement =>
        insert(env, "comment_likes", { comment_id: EDITED, user_id: testAccountId(account) }),
    ),
    insert(env, "comment_revisions", {
      id: 1003,
      comment_id: EDITED,
      text: "I like streams of three hours.",
      mentions: "[]",
      written_at: now - 6 * DAY_MS,
      edited_at: now - 5 * DAY_MS,
    }),
    insert(env, "answer_ranges", {
      id: range,
      streamer_id: PAGE,
      entry_id: TOPIC,
      comment_id: ANSWERED,
      source: "manual",
      started_at: answeredAt,
      ended_at: answeredAt + 2 * MINUTE_MS,
      ended_by: "manual",
      event_id: PAST_EVENT,
      title: "Weekly stream",
      started_by: testAccountId("owner"),
    }),
    insert(env, "answer_range_links", {
      range_id: range,
      platform: "other",
      url: VOD_URL,
      stream_started_at: now - 7 * DAY_MS,
      offset_s: 1800,
      end_offset_s: 1920,
    }),
  ];
}

function pollScenarios(env: AppEnv, now: number): D1PreparedStatement[] {
  const poll = (id: string, author: TestAccount, title: string, options: string[], values: Row): D1PreparedStatement =>
    insert(env, "entries", {
      id,
      streamer_id: PAGE,
      author_id: testAccountId(author),
      kind: "choice",
      title,
      options: JSON.stringify(options),
      ...values,
    });
  const setup: string = fixtureId(1013);
  const finished: string = fixtureId(1014);
  const battleStart: number = now - DAY_MS;
  return [
    poll(fixtureId(1011), "viewer", "Which game mode is better?", ["Yes", "No"], {
      kind: "binary",
      binary_labels: '["Co-op","Versus"]',
      created_at: now - HOUR_MS,
      ends_at: now + 7 * DAY_MS,
    }),
    // Its time is over, and the owner has not revealed the results.
    poll(ENDED_POLL, "owner", "Pick the next charity goal", ["Animals", "Schools", "Trees", "Oceans"], {
      created_at: now - 2 * DAY_MS,
      ends_at: now - HOUR_MS,
    }),
    ...(["viewer", "other_viewer", "approved"] as const).map(
      (account, index): D1PreparedStatement =>
        insert(env, "entry_votes", {
          entry_id: ENDED_POLL,
          user_id: testAccountId(account),
          choice: index === 2 ? 0 : index,
          voted_at: now - DAY_MS,
        }),
    ),
    poll(setup, "owner", "Mash Battle: tea or coffee", ["Tea", "Coffee"], { created_at: now - HOUR_MS }),
    insert(env, "entry_mash", { entry_id: setup, duration_s: 30, phase: "setup" }),
    poll(finished, "owner", "Mash Battle: cats or dogs", ["Cats", "Dogs"], { created_at: battleStart - HOUR_MS }),
    insert(env, "entry_mash", {
      entry_id: finished,
      duration_s: 30,
      phase: "finished",
      starts_at: battleStart,
      ends_at: battleStart + 30_000,
      winner: 0,
    }),
    insert(env, "mash_taps", { entry_id: finished, user_id: testAccountId("viewer"), side: 0, taps: 142 }),
    insert(env, "mash_taps", {
      entry_id: finished,
      user_id: testAccountId("other_viewer"),
      side: 1,
      taps: 97,
      assisted_taps: 20,
    }),
  ];
}

function scheduleScenarios(env: AppEnv, now: number): D1PreparedStatement[] {
  const hour: number = now - (now % HOUR_MS);
  const event = (id: string, title: string, startsAt: number, values: Row = {}): D1PreparedStatement =>
    insert(env, "stream_events", {
      id,
      streamer_id: PAGE,
      title,
      notes: "Synthetic stream.",
      starts_at: startsAt,
      duration_min: 120,
      platform: "other",
      url: "https://example.test/live",
      tz: "UTC",
      created_at: now,
      updated_at: now,
      ...values,
    });
  const next: string = fixtureId(1031);
  // The weekly series starts in two days, at 18:00 UTC.
  const first = localDateOf(now + 2 * DAY_MS, "UTC");
  const days: number = 1 << weekdayOf(first);
  const rule = { first, hour: 18, minute: 0, zone: "UTC", days, until: null };
  const starts: number[] = expandSeries(rule, now + SERIES_HORIZON_MS);
  const series = { title: "Weekly community stream", notes: "", duration_min: 120, tz: "UTC", repeat_days: days };
  const channel = { platform: "other", url: "https://example.test/live" };
  return [
    event(LIVE_EVENT, "Live now: open questions", hour - HOUR_MS, { status: "live", duration_min: 720 }),
    event(next, "Co-op night with viewers", hour + DAY_MS),
    insert(env, "stream_event_topics", { event_id: next, entry_id: TOPIC }),
    insert(env, "stream_event_games", { event_id: next, game_id: "509658", game_name: "Just Chatting" }),
    event(fixtureId(1032), "Cancelled: art stream", hour + 3 * DAY_MS, { status: "cancelled" }),
    event(fixtureId(1033), "Short stream without a recording", hour - DAY_MS, { status: "ended", duration_min: 60 }),
    event(PAST_EVENT, "Weekly stream", now - 7 * DAY_MS, { status: "ended", vod_url: VOD_URL }),
    insert(env, "stream_series", {
      id: SERIES,
      streamer_id: PAGE,
      written_through: starts[starts.length - 1],
      hour: rule.hour,
      minute: rule.minute,
      ...series,
      ...channel,
      topics: "[]",
    }),
    ...starts.map(
      (startsAt: number, index: number): D1PreparedStatement =>
        event(fixtureId(1100 + index), series.title, startsAt, { ...series, series_id: SERIES }),
    ),
  ];
}

function moderationScenarios(env: AppEnv, now: number): D1PreparedStatement[] {
  const report = (id: number, reporter: TestAccount, values: Row): D1PreparedStatement =>
    insert(env, "content_reports", {
      id: fixtureId(id),
      target_kind: "comment",
      target_id: SPAM,
      streamer_id: PAGE,
      reporter_id: testAccountId(reporter),
      target_author_id: testAccountId("approved"),
      reason: "spam",
      snapshot: SPAM_TEXT,
      created_at: now - HOUR_MS,
      ...values,
    });
  const held = (id: number, kind: string, flag: string, payload: object, values: Row = {}): D1PreparedStatement =>
    insert(env, "held_posts", {
      id: fixtureId(id),
      streamer_id: PAGE,
      author_id: testAccountId("other_viewer"),
      kind,
      payload: JSON.stringify(payload),
      flag,
      created_at: now - id * MINUTE_MS,
      ...values,
    });
  const topic = (title: string, body: string, category: string): object => ({
    action: "create",
    kind: "topic",
    title,
    body,
    category,
    duration: 0,
  });
  const poll = { action: "create", kind: "choice", title: "Synthetic held poll", options: ["One", "Two"], duration: 0 };
  const comment = { action: "comment", id: TOPIC, text: "A synthetic held comment.", mentions: [] };
  const care = { action: "comment", id: TOPIC, text: "A synthetic comment that needs support.", mentions: [] };
  const edit = { action: "edit", id: EDITED, text: "A synthetic held edit.", mentions: [] };
  const resolved = { resolved_at: now - HOUR_MS, resolved_by: testAccountId("admin") };
  return [
    // Two reports of one comment make one group.
    report(1080, "viewer", {}),
    report(1081, "other_viewer", { details: "The link is not safe." }),
    report(1082, "other_viewer", {
      target_kind: "entry",
      target_id: fixtureId(10),
      target_author_id: testAccountId("viewer"),
      reason: "other",
      details: "The text repeats many times.",
      snapshot: "What should we discuss next?",
    }),
    report(1083, "viewer", {
      target_id: fixtureId(14),
      target_author_id: testAccountId("other_viewer"),
      snapshot: "A nested follow-up.",
      status: "dismissed",
      ...resolved,
    }),
    report(1084, "viewer", {
      target_id: REMOVED,
      snapshot: "A synthetic insult.",
      reason: "harassment",
      status: "actioned",
      ...resolved,
    }),
    held(1090, "topic", "spam", topic("Synthetic held topic", "The AI review holds this topic.", "Gaming")),
    held(1091, "poll", "harassment", poll),
    held(1092, "mash", "violence", {
      action: "create",
      kind: "mash",
      title: "Synthetic held battle",
      options: ["Red", "Blue"],
      durationS: 30,
    }),
    held(1093, "comment", "harassment", comment, { entry_id: TOPIC }),
    held(1094, "comment", "self_harm", care, { entry_id: TOPIC, author_id: testAccountId("viewer") }),
    held(1095, "edit", "sexual", edit, { entry_id: TOPIC, comment_id: EDITED }),
    held(1096, "topic", "spam", topic("Synthetic held idea", "The AI review holds this idea.", "feature"), {
      streamer_id: OFFICIAL_BOARD_ID,
    }),
    insert(env, "page_blocks", {
      streamer_id: PAGE,
      user_id: testAccountId("rejected"),
      created_at: now - DAY_MS,
      created_by: testAccountId("owner"),
      reason: "Synthetic block.",
      source: "page",
    }),
  ];
}

const support = (values: Partial<SupportSummary>): SupportSummary => ({
  events: {},
  amounts: {},
  money: {},
  anonymous: 0,
  ...values,
});

const platform = (chatMessages: number, people: number, values: Partial<PlatformSummary>): PlatformSummary => ({
  chatMessages,
  removedMessages: 0,
  peopleInChat: people,
  atLeast: false,
  contributors: { total: people, seenBefore: Math.floor(people / 3) },
  support: support({}),
  ...values,
});

// Spreads a total over the buckets: each bucket gets a different share, and the shares add to the total.
function spread(total: number, buckets: number): number[] {
  const weights: number[] = Array.from({ length: buckets }, (_, index: number): number => 1 + ((index * 7) % 5));
  const sum: number = weights.reduce((left: number, right: number): number => left + right, 0);
  const counts: number[] = weights.map((weight: number): number => Math.floor((total * weight) / sum));
  counts[0] += total - counts.reduce((left: number, right: number): number => left + right, 0);
  return counts;
}

const FULL_PLATFORMS = {
  twitch: platform(840, 96, {
    removedMessages: 4,
    support: support({
      events: { follow: 12, subscription: 5, gift: 1, bits: 3, raid: 1 },
      amounts: { gift: 5, bits: 700 },
      anonymous: 1,
    }),
  }),
  youtube: platform(310, 41, {
    atLeast: true,
    support: support({
      events: { membership: 2, super_chat: 3 },
      amounts: { super_chat: 2500 },
      money: { USD: 2500 },
    }),
  }),
  // The connection does not read support events.
  kick: platform(75, 12, { support: null }),
} as const;

interface SessionFixture {
  id: number;
  start: number;
  minutes: number;
  startedBy: "twitch" | "schedule";
  title: string;
  eventId: string;
  platforms: Partial<Record<SessionPlatform, PlatformSummary>>;
  pollVotes: number;
  topicsFeatured: number;
}

function sessionReport(fixture: SessionFixture): SessionReport {
  const { start, minutes, startedBy, title, platforms } = fixture;
  const end: number = start + minutes * MINUTE_MS;
  const buckets: number = Math.ceil((end - start) / BUCKET_MS);
  const names = Object.keys(platforms) as SessionPlatform[];
  const chat: Partial<Record<ActivityPlatform, number[]>> = {};
  const events: Partial<Record<ActivityPlatform, number[]>> = {};
  for (const name of names) {
    const counts: PlatformSummary = platforms[name]!;
    chat[name] = spread(counts.chatMessages, buckets);
    const total: number = Object.values(counts.support?.events ?? {}).reduce(
      (sum: number, value: number): number => sum + value,
      0,
    );
    events[name] = spread(total, buckets);
  }
  const timeline: SessionTimeline = {
    v: 1,
    bucketMs: BUCKET_MS,
    start,
    chat,
    support: events,
    votes: spread(fixture.pollVotes, buckets),
    intervals: names.map((name) => ({ platform: name, from: start, to: end, endedBy: "provider" as const })),
    gaps: names.includes("youtube")
      ? [{ platform: "youtube", reason: "outage", from: start + 30 * MINUTE_MS, to: start + 40 * MINUTE_MS }]
      : [],
    markers: fixture.topicsFeatured > 0 ? [{ at: start + 30 * MINUTE_MS, kind: "topic" }] : [],
  };
  return sessionReportSchema.parse({
    summary: {
      v: 1,
      startedAt: start,
      endedAt: end,
      startedBy,
      endedBy: startedBy === "schedule" ? "schedule" : "provider",
      title,
      platforms,
      page: {
        pollVotes: fixture.pollVotes,
        topicsFeatured: fixture.topicsFeatured,
        authorsCredited: fixture.topicsFeatured,
      },
      historySince: start - 30 * DAY_MS,
    },
    timeline,
  });
}

function reportScenarios(env: AppEnv, now: number): D1PreparedStatement[] {
  const full: SessionFixture = {
    id: 1200,
    start: now - 7 * DAY_MS,
    minutes: 120,
    startedBy: "twitch",
    title: "Weekly stream",
    eventId: PAST_EVENT,
    platforms: FULL_PLATFORMS,
    pollVotes: 0,
    topicsFeatured: 1,
  };
  // A stream of the schedule without a connected channel: the report has only the counts of the page.
  const short: SessionFixture = {
    id: 1201,
    start: now - DAY_MS - 30 * MINUTE_MS,
    minutes: 60,
    startedBy: "schedule",
    title: "Short stream without a recording",
    eventId: fixtureId(1033),
    platforms: {},
    pollVotes: 3,
    topicsFeatured: 0,
  };
  const violation = (id: number, name: string, category: string, minutes: number, values: Row): D1PreparedStatement =>
    insert(env, "chat_violations", {
      id: fixtureId(id),
      streamer_id: PAGE,
      platform: "twitch",
      platform_user_id: `synthetic-${name}`,
      display_name: name,
      message_id: `synthetic-message-${id}`,
      category,
      decision: "hidden",
      created_at: full.start + minutes * MINUTE_MS,
      ...values,
    });
  return [
    ...[full, short].map((fixture: SessionFixture): D1PreparedStatement => {
      const { summary, timeline } = sessionReport(fixture);
      return insert(env, "stream_sessions", {
        id: fixtureId(fixture.id),
        streamer_id: PAGE,
        status: "ended",
        started_at: summary.startedAt,
        ended_at: summary.endedAt,
        started_by: summary.startedBy,
        ended_by: summary.endedBy,
        event_id: fixture.eventId,
        title: summary.title,
        summary: JSON.stringify(summary),
        timeline: JSON.stringify(timeline),
        created_at: summary.startedAt,
        updated_at: summary.endedAt,
      });
    }),
    insert(env, "stream_session_topics", {
      session_id: fixtureId(full.id),
      entry_id: TOPIC,
      first_featured_at: full.start + 30 * MINUTE_MS,
      times: 1,
    }),
    insert(env, "stream_session_polls", { session_id: fixtureId(short.id), entry_id: ENDED_POLL, votes: 3 }),
    // Three violations of one chatter: the list recommends a ban.
    violation(1210, "SpamFalcon", "spam", 20, {}),
    violation(1211, "SpamFalcon", "spam", 25, { decision: "timeout", duration_sec: 600 }),
    violation(1212, "SpamFalcon", "harassment", 50, { decision: "timeout", duration_sec: 3600 }),
    violation(1213, "LoudOtter", "harassment", 70, {}),
  ];
}

// The board already has a planned idea. These ideas have the other states.
const IDEAS = [
  { id: 91, title: "Add a dark map theme", category: "feature", status: "review", reason: null },
  { id: 92, title: "Fix the poll timer after sleep", category: "bug", status: "progress", reason: null },
  { id: 93, title: "Show focus on each button", category: "a11y", status: "shipped", reason: null },
  { id: 94, title: "Translate the page to Latin", category: "lang", status: "declined", reason: "Too few readers." },
] as const;

function ideaScenarios(env: AppEnv, now: number): D1PreparedStatement[] {
  return IDEAS.map(
    (idea, index: number): D1PreparedStatement =>
      insert(env, "entries", {
        id: fixtureId(idea.id),
        streamer_id: OFFICIAL_BOARD_ID,
        author_id: testAccountId(index % 2 === 0 ? "other_viewer" : "owner"),
        kind: "topic",
        title: idea.title,
        body: "A synthetic suggestion.",
        category: idea.category,
        options: "[]",
        created_at: now - (index + 1) * DAY_MS,
        status: idea.status,
        status_reason: idea.reason,
        status_changed_at: idea.status === "review" ? null : now - HOUR_MS,
      }),
  );
}

/** All feature scenarios. The accounts, the pages and the community fixtures must exist first. */
export function scenarioFixtures(env: AppEnv, now: number): D1PreparedStatement[] {
  return [
    ...pageScenarios(env),
    // The schedule links to the topic, and the answer in the topic links to the schedule.
    scenarioTopic(env, now),
    ...scheduleScenarios(env, now),
    ...discussionScenarios(env, now),
    ...pollScenarios(env, now),
    ...moderationScenarios(env, now),
    ...reportScenarios(env, now),
    ...ideaScenarios(env, now),
  ];
}
