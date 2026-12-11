import { CHANNEL_PLATFORMS } from "../../db/enums";
import type { AppEnv } from "../env";
import {
  PLATFORM_CAPABILITIES,
  type ActivityChat,
  type ActivityEvent,
  type ActivityPlatform,
  type ChannelStatus,
  type ChannelStatusCode,
} from "../lib/activity";
import {
  POST_SCOPES,
  TIMER_MESSAGES_MIN,
  VIEWER_COOLDOWN_MS,
  botPlatform,
  builtinCommand,
  commandName,
  moderationGranted,
  postGranted,
  safeReply,
  type ChatBotCommand,
  type ChatBotSettings,
  type ChatBotTimer,
} from "../lib/chat-bot";
import {
  AI_CHECK_TIMEOUT_MS,
  AiCheckBudget,
  escalationTimeout,
  ladderStart,
  worthChecking,
  type AiCategory,
  type AiCheckDay,
} from "../lib/chat-ai-check";
import {
  AUTO_ACTIONS_MAX,
  AUTO_ACTION_WINDOW_MS,
  RepeatTracker,
  brokenFilter,
  exempt,
  messageText,
  type ChatFilter,
} from "../lib/chat-filters";
import { chatModerationSchema, type ChatModeration, type ModerationResult } from "../lib/chat-moderation";
import { recordAudit } from "./audit.server";
import { commandAnswer } from "./chat-bot-answers.server";
import { moderateChat, postChat } from "./chat-bot-send.server";
import { readChatBotSettings } from "./chat-bot.server";
import { banMarkStatement, classifyChat, priorViolations, recordViolation } from "./chat-ai-check.server";
import { chatAuditEntry } from "./chat-moderation.server";
import {
  YOUTUBE_BAN_UNITS,
  YOUTUBE_DELETE_UNITS,
  YOUTUBE_FILTER_POOL,
  YOUTUBE_LOW_BUDGET_SHARE,
  YOUTUBE_POST_UNITS,
  YOUTUBE_REPLY_POOL,
  spendYoutubeQuota,
  type YoutubePool,
} from "./channel-ingest-limits";
import type { Connection } from "./channel-ingest-state";
import { ProviderError, ReauthRequired } from "./channel-providers.server";
import { channelsOff, type StoredTokens } from "./channel-tokens.server";

/**
 * The chatbot of one page (issue #1044, docs/chat-bot.md), inside the page's ChannelIngest object. It answers the
 * built-in and the custom commands in live chat messages, and posts the timers, as the streamer's own account, on
 * each platform where the owner turned posting on and the authorization allows it. A message from a reconnect
 * snapshot, or one sent before the live window, is not live and runs nothing.
 *
 * The waits of commands are in memory: a command waits its cooldown on each platform, one viewer gets one answer to
 * one command in VIEWER_COOLDOWN_MS, and each platform takes at most one post each POST_GAP_MS. An eviction of the
 * object forgets them: the next command after it can answer at once. The time of the last post of each timer is in
 * storage, so an eviction never makes a timer post early. Its count of chat messages starts again at 0 after one.
 *
 * Answers and timer posts take one way to the platform (`deliver`): one line of posts for each platform, and a check
 * just before each send.
 *
 * The logs have the platform, a fixed code, and an HTTP status. They never have a message, a user ID, or a token.
 */

/** At most one post on one platform in this time. */
export const POST_GAP_MS = 1_000;
/** After a 429 of the platform, no post for this long. */
export const RATE_LIMIT_WAIT_MS = 30_000;
/** The settings, the scopes and the handle are read from D1 again after this long. A save reads them at once. */
export const CONFIG_TTL_MS = 60_000;
/** The most viewer waits kept. Past it, the oldest go first. */
const VIEWERS_MAX = 5_000;
/** A dropped command is logged at most this often for each platform and reason. */
const DROP_LOG_MS = 60_000;
/** The storage key of the time of the last post of each timer on each platform (`<timer id>:<platform>`). */
export const TIMER_MARKS_KEY = "chatBotTimers";
/** The storage key of the count of AI checks of the UTC day. */
export const AI_CHECKS_KEY = "chatAiChecks";

/**
 * What started an automatic moderation: a filter, or the AI check. Null: the owner. An automatic moderation never
 * bans: only the owner bans (docs/chat-bot.md#ai-check).
 */
export type ModerationOrigin = ChatFilter | "ai" | null;

/** What the chatbot needs from the page's ChannelIngest object. */
export interface ChatBotDeps {
  env: AppEnv;
  streamerId: () => string | undefined;
  connection: (platform: ActivityPlatform) => Promise<Connection | null>;
  freshTokens: (platform: ActivityPlatform, connection: Connection) => Promise<StoredTokens>;
  setStatus: (
    platform: ActivityPlatform,
    connection: Connection,
    status: ChannelStatus,
    code: ChannelStatusCode | null,
  ) => Promise<void>;
  /** The live chat of the YouTube broadcast that the poll found, or null. */
  liveChatId: () => Promise<string | null>;
  /** Keeps the object alive until the work ends. */
  waitUntil: (work: Promise<unknown>) => void;
  /** The storage of the object: the times of the last timer posts. */
  storage: DurableObjectStorage;
  /** Sets the alarm of the object to `at`, unless it already runs earlier. */
  schedule: (at: number) => Promise<void>;
  /** Removes a message from the feed of the object, for a platform that sends no event for a delete. */
  deleted: (platform: ActivityPlatform, messageId: string) => void;
  /** The AI check flagged a message: the object marks it and sends the `flag` event (docs/chat-bot.md#ai-check). */
  flagged: (platform: ActivityPlatform, messageId: string, category: AiCategory) => void;
  /** The start of the stream session that counts now, or null: the ladder of automatic timeouts counts from it. */
  streamStart: (now: number) => number | null;
}

/** What a chat message asks for: a built-in command, or a custom command with its id and name. */
type Job = { kind: "builtin"; command: ChatBotCommand } | { kind: "custom"; id: string; name: string };

/** One post: an answer or a timer. `still` checks, with settings read again, that the post is still wanted. */
interface Delivery {
  platform: ActivityPlatform;
  epoch: number;
  streamerId: string;
  still: (config: Config) => boolean;
  text: () => Promise<string>;
  replyTo: string | null;
  /** The YouTube pool that the post also spends: YOUTUBE_REPLY_POOL for an answer, as viewers set its pace. */
  pool: YoutubePool | null;
  /** Runs just before the post goes out, after every check passed: a timer marks its real send here. */
  sending?: () => Promise<void>;
}

/** When a timer last posted on a platform, and the count of messages of viewers there at that time. */
interface TimerMark {
  at: number;
  heard: number;
}

/** What one run of the timers found: the next timer, a timer that waits for messages, and the marks it kept. */
interface TimerPlan {
  next: number;
  waiting: boolean;
  changed: boolean;
  seen: Set<string>;
}

/** One timer on one platform, in one run. */
interface TimerStep {
  config: Config;
  epoch: number;
  id: string;
  timer: ChatBotTimer;
  platform: ActivityPlatform;
  marks: Map<string, TimerMark>;
  now: number;
}

export interface Config {
  streamerId: string;
  settings: ChatBotSettings;
  handle: string | null;
  /** The owner of the page: the actor of the audit rows of the filters. */
  ownerId: string | null;
  /** The stored scopes of each connection. Missing: no connection. */
  scopes: Partial<Record<ActivityPlatform, string[]>>;
  at: number;
}

type DropReason = "rate" | "quota" | "failed" | "filter_cap" | "ai_cap";

export class ChatBotHost {
  private config: Config | null = null;
  /** Counts setting changes: a read that a change overtook is not kept. */
  private epoch = 0;
  private readonly cooldowns = new Map<string, number>();
  private readonly viewers = new Map<string, number>();
  /** When each platform got its last post. */
  private readonly postedAt = new Map<ActivityPlatform, number>();
  /** The last post of each platform in flight: the next post of the platform waits for it. */
  private readonly sending = new Map<ActivityPlatform, Promise<void>>();
  /** When each platform last sent a post. The gap counts from here, not from the arrival of the command. */
  private readonly sentAt = new Map<ActivityPlatform, number>();
  private readonly blockedUntil = new Map<ActivityPlatform, number>();
  private readonly loggedAt = new Map<string, number>();
  private readonly work = new Set<Promise<void>>();
  /** The live chat messages of viewers on each platform since the object started. */
  private readonly heard = new Map<ActivityPlatform, number>();
  /** The marks of the timers, read from storage on first use. */
  private marks: Map<string, TimerMark> | null = null;
  /** When the next timer is due. Null: not known (a start, an eviction, or a change of the settings). */
  private nextDueAt: number | null = null;
  /** A timer is due, but its platform had too few messages since its last post: each message checks again. */
  private waiting = false;
  private running: Promise<void> | null = null;
  /** Counts wipes: a timer run that a wipe overtook writes nothing back. */
  private wipes = 0;
  /** The recent messages of each viewer, for the repeat filter. */
  private readonly repeats = new RepeatTracker();
  /** When each platform had its automatic actions in the last AUTO_ACTION_WINDOW_MS. */
  private readonly autoActions = new Map<ActivityPlatform, number[]>();
  /** The budget of AI checks of the page: per minute and per UTC day. */
  private readonly budget = new AiCheckBudget();
  /** The last AI action of each viewer: the next one waits for it, so the count of earlier violations is right. */
  private readonly chatterTurns = new Map<string, Promise<void>>();

  constructor(private readonly deps: ChatBotDeps) {}

  /** Reads the count of AI checks of the day from storage. The object calls it once, before its first event. */
  async loadBudget(): Promise<void> {
    this.budget.restore(await this.deps.storage.get<AiCheckDay>(AI_CHECKS_KEY));
  }

  /**
   * The AI check of a new live message (docs/chat-bot.md#overlay-hold): whether the check reads it, and the hold of the
   * overlay in milliseconds. The check reads a live message of a viewer (no exempt badge, not the channel) with letters,
   * on a platform of the chatbot, while the budget of the page has a check left; it takes one check of the budget.
   * With the copy of the settings loaded, the check runs only while it is on, and the hold is its delay. Without the
   * copy (a start of the object, or a save just now), the check runs with no hold: it reads the settings first and
   * gives the check back when it is off. A late flag then takes the message off the overlay. Synchronous: the hold goes
   * out with the message.
   */
  screening(event: ActivityEvent, now: number = Date.now()): { check: boolean; hold: number } {
    const none = { check: false, hold: 0 };
    if (event.kind !== "chat" || !event.live || !this.aiAvailable()) return none;
    const config: Config | null = this.config;
    if (config !== null && !config.settings.aiCheck.enabled) return none;
    if (!botPlatform(event.platform) || exempt(event) || !worthChecking(messageText(event))) return none;
    if (!this.budget.take(now)) {
      this.dropped(event.platform, "ai_cap", now);
      return none;
    }
    this.track(this.deps.storage.put(AI_CHECKS_KEY, this.budget.day));
    return { check: true, hold: config === null ? 0 : config.settings.aiCheck.holdMs };
  }

  /** Workers AI is bound, and the deployment runs the chatbot. */
  private aiAvailable(): boolean {
    return this.deps.env.AI !== undefined && this.deps.env.APP_ENV !== "test" && !channelsOff(this.deps.env);
  }

  /**
   * A live chat message counts for the timers of its platform, unless the streamer sent it (the posts of the bot are
   * the streamer's messages). A command in it starts its answer. Everything else does nothing.
   */
  receive(event: ActivityEvent, checked = false, now: number = Date.now()): void {
    // The test deployment and a feed that is off post nothing (docs/test-environment.md).
    if (this.deps.env.APP_ENV === "test" || channelsOff(this.deps.env)) return;
    // A permanent ban, from StreamBullets or from the platform's own tools: the viewer leaves the naughty list.
    if (event.kind === "ban" && event.until === null) this.track(this.banned(event.platform, event.userId, now));
    if (event.kind !== "chat" || !event.live) return;
    if (event.user.id !== event.channelId) {
      this.heard.set(event.platform, (this.heard.get(event.platform) ?? 0) + 1);
      if (this.nextDueAt === null || this.waiting || now >= this.nextDueAt || this.configStale(now))
        this.track(this.runTimers());
    }
    // A filter and the AI check act on the messages of viewers only: never on the streamer, a moderator, or the
    // channel owner.
    if (!exempt(event)) this.track(this.screen(event, checked, now));
    const name: string | null = commandName(event.text);
    if (name !== null) this.track(this.answer(event, name, now));
  }

  /**
   * The alarm of the object: the timers that are due post. The object sets its alarm for other work too, and can set
   * it later than the next timer. An alarm before the next timer therefore sets the alarm to that timer again.
   */
  async alarm(): Promise<void> {
    if (this.deps.env.APP_ENV === "test" || channelsOff(this.deps.env)) return;
    if (this.nextDueAt !== null && Date.now() < this.nextDueAt && !this.configStale(Date.now())) {
      if (Number.isFinite(this.nextDueAt)) await this.deps.schedule(this.nextDueAt);
      return;
    }
    await this.runTimers();
  }

  /**
   * The copy of the settings is older than CONFIG_TTL_MS, or there is none. A save whose notice to the object failed
   * then reaches the timers at the next message or alarm: the plan of the timers does not wait for a notice.
   */
  private configStale(now: number): boolean {
    return this.config === null || now - this.config.at >= CONFIG_TTL_MS;
  }

  /**
   * Keeps the object alive until the work ends. A failure of the work (for example a database read that failed) is
   * logged with a fixed code and the name of the error, never with a message, a user ID, or a token.
   */
  private track(task: Promise<void>): void {
    const tracked: Promise<void> = task
      .catch((error: unknown): void => {
        console.warn("chat_bot_task_failed", { cause: errorName(error) });
      })
      .finally((): void => {
        this.work.delete(tracked);
      });
    this.work.add(tracked);
    this.deps.waitUntil(tracked);
  }

  /** The settings, a connection, or its scopes changed: the next command reads them again. */
  configChanged(): void {
    this.epoch += 1;
    this.config = null;
    // The next message or alarm plans the timers again.
    this.nextDueAt = null;
  }

  /** Waits for the answers in flight (tests). */
  async settled(): Promise<void> {
    while (this.work.size > 0) await Promise.allSettled(this.work);
  }

  /** Forgets the waits: the page went away. */
  wipe(): void {
    this.configChanged();
    this.wipes += 1;
    this.cooldowns.clear();
    this.viewers.clear();
    this.postedAt.clear();
    this.sentAt.clear();
    this.blockedUntil.clear();
    this.heard.clear();
    this.repeats.clear();
    this.autoActions.clear();
    this.budget.clear();
    this.chatterTurns.clear();
    this.marks = null;
    this.waiting = false;
  }

  /** The settings and the scopes. `fresh` reads them from D1 also when the copy is new: a moderation does. */
  private async load(now: number, fresh = false): Promise<Config | null> {
    if (!fresh && this.config && now - this.config.at < CONFIG_TTL_MS) return this.config;
    const streamerId: string | undefined = this.deps.streamerId();
    if (streamerId === undefined) return null;
    const epoch: number = this.epoch;
    const { DB } = this.deps.env;
    const [settings, rows, page] = await Promise.all([
      readChatBotSettings(DB, streamerId),
      DB.prepare("SELECT platform, scopes FROM channel_connections WHERE streamer_id=?")
        .bind(streamerId)
        .all<{ platform: ActivityPlatform; scopes: string }>(),
      DB.prepare("SELECT handle, owner_id FROM streamers WHERE id=?")
        .bind(streamerId)
        .first<{ handle: string; owner_id: string }>(),
    ]);
    const config: Config = {
      streamerId,
      settings,
      handle: page?.handle ?? null,
      ownerId: page?.owner_id ?? null,
      scopes: Object.fromEntries(rows.results.map((row) => [row.platform, row.scopes.split(" ")])),
      at: now,
    };
    if (epoch === this.epoch) this.config = config;
    return config;
  }

  /** The owner turned posting on for the platform, and the authorization allows posting. */
  private canPost(config: Config | null, platform: ActivityPlatform): config is Config & { handle: string } {
    const scopes: string[] | undefined = config?.scopes[platform];
    return Boolean(
      config?.handle &&
        botPlatform(platform) &&
        config.settings.platforms[platform] &&
        scopes &&
        postGranted(platform, scopes),
    );
  }

  /** The command of a name: a built-in command, or a custom command with this name. */
  private job(config: Config, name: string): Job | null {
    const command: ChatBotCommand | null = builtinCommand(name);
    if (command !== null) return { kind: "builtin", command };
    const found = Object.entries(config.settings.custom).find(([, item]): boolean => item.name === name);
    return found ? { kind: "custom", id: found[0], name } : null;
  }

  /** Posting is allowed on the platform, and the command is on (a custom command still has its name). */
  private allowed(config: Config | null, platform: ActivityPlatform, job: Job): config is Config & { handle: string } {
    if (!this.canPost(config, platform)) return false;
    if (job.kind === "builtin") return config.settings.builtins[job.command].enabled;
    const item = config.settings.custom[job.id];
    return item !== undefined && item.enabled && item.name === job.name;
  }

  /** Posting is allowed on the platform, and the timer is on with this message (YouTube: when timers post there). */
  private timerAllowed(config: Config | null, platform: ActivityPlatform, id: string, message: string): boolean {
    if (!this.canPost(config, platform)) return false;
    if (platform === "youtube" && !config.settings.timersOnYoutube) return false;
    const timer = config.settings.timers[id];
    return timer !== undefined && timer.enabled && timer.message === message;
  }

  /**
   * Whether the post still goes out, just before its send. The post can wait for a token refresh, a database read,
   * or the post before it. In that time the owner can turn posting, the command or the timer off, or change its text;
   * a reconnect or a disconnect can change the connection; an admin can suspend the page; and the platform can ask to
   * wait after a 429. Each of them stops the post.
   */
  private async readyToSend(
    epoch: number,
    platform: ActivityPlatform,
    still: (config: Config) => boolean,
    connectionId: string,
  ): Promise<boolean> {
    if ((this.blockedUntil.get(platform) ?? 0) > Date.now()) {
      this.dropped(platform, "rate", Date.now());
      return false;
    }
    if (this.epoch !== epoch) {
      const config: Config | null = await this.load(Date.now());
      if (!config || !still(config)) return false;
    }
    const current: Connection | null = await this.deps.connection(platform);
    return current?.id === connectionId && current.status !== "needs_reauth" && !current.suspended;
  }

  private async answer(event: ActivityChat, name: string, now: number): Promise<void> {
    const epoch: number = this.epoch;
    const config: Config | null = await this.load(now);
    const platform: ActivityPlatform = event.platform;
    const job: Job | null = config ? this.job(config, name) : null;
    if (job === null || !this.allowed(config, platform, job)) return;
    // No await between the checks and the marks: two messages at one time cannot both pass.
    const key: string = job.kind === "builtin" ? job.command : `custom:${job.id}`;
    const commandKey = `${platform}:${key}`;
    const viewerKey = `${platform}:${event.user.id}:${key}`;
    if ((this.cooldowns.get(commandKey) ?? 0) > now || (this.viewers.get(viewerKey) ?? 0) > now) return;
    if (!this.postAllowed(platform, now)) return this.dropped(platform, "rate", now);
    const cooldownSec: number =
      job.kind === "builtin"
        ? config.settings.builtins[job.command].cooldownSec
        : config.settings.custom[job.id].cooldownSec;
    this.cooldowns.set(commandKey, now + cooldownSec * 1000);
    this.markViewer(viewerKey, now);
    this.postedAt.set(platform, now);
    const { streamerId, handle } = config;
    if (job.kind === "builtin") {
      const { command } = job;
      return this.deliver({
        platform,
        epoch,
        streamerId,
        still: (current: Config): boolean => this.allowed(current, platform, job),
        text: (): Promise<string> => commandAnswer(this.deps.env, command, { streamerId, handle }, now),
        replyTo: platform === "youtube" ? null : event.messageId,
        pool: YOUTUBE_REPLY_POOL,
      });
    }
    // A reply that the owner changed while the answer waited is not sent: the answer with the new reply goes next time.
    const reply: string = config.settings.custom[job.id].reply;
    return this.deliver({
      platform,
      epoch,
      streamerId,
      still: (current: Config): boolean =>
        this.allowed(current, platform, job) && current.settings.custom[job.id]?.reply === reply,
      text: (): Promise<string> => Promise.resolve(safeReply(reply)),
      replyTo: platform === "youtube" ? null : event.messageId,
      pool: YOUTUBE_REPLY_POOL,
    });
  }

  /** Sends one post: an answer or a timer. Each post on a platform waits its turn and its check before the send. */
  private async deliver(post: Delivery): Promise<void> {
    const { platform } = post;
    let used: { connectionId: string; updatedAt: number } | null = null;
    try {
      const connection: Connection | null = await this.deps.connection(platform);
      if (!connection || connection.status === "needs_reauth" || connection.suspended) return;
      const text: string = await post.text();
      const tokens: StoredTokens = await this.deps.freshTokens(platform, connection);
      used = { connectionId: connection.id, updatedAt: tokens.updatedAt };
      const liveChatId: string | null = platform === "youtube" ? await this.deps.liveChatId() : null;
      await this.inTurn(platform, async (): Promise<void> => {
        if (!(await this.readyToSend(post.epoch, platform, post.still, connection.id))) return;
        // The units go only for a post that is sent: a post dropped before its send costs nothing.
        if (platform === "youtube" && liveChatId !== null) {
          const at: number = Date.now();
          const spent = await spendYoutubeQuota(
            this.deps.env.DB,
            post.streamerId,
            YOUTUBE_POST_UNITS,
            at,
            YOUTUBE_LOW_BUDGET_SHARE,
            post.pool,
          );
          if (spent === null) return this.dropped(platform, "quota", at);
        }
        await post.sending?.();
        await postChat(this.deps.env, {
          platform,
          channelId: connection.externalId,
          accessToken: tokens.accessToken,
          text,
          replyTo: post.replyTo,
          liveChatId,
        });
      });
    } catch (error: unknown) {
      await this.failed(platform, error, used);
    }
  }

  // Moderation ------------------------------------------------------------------------------------------------------

  /**
   * One moderation of the owner in Live chat (docs/chat-bot.md#moderation): delete a message, or time out or ban its
   * sender, as the streamer's own account. It reads the settings and the scopes from D1, not from the copy, so a
   * switch that the owner just turned off stops it. Just before the call it checks the connection again, as a post
   * does. YouTube units go only for a call that goes out. The answer names why nothing happened.
   */
  async moderate(moderation: ChatModeration, origin: ModerationOrigin = null): Promise<ModerationResult> {
    if (this.deps.env.APP_ENV === "test" || channelsOff(this.deps.env)) return "unavailable";
    // Automation never bans: only the owner bans, by hand. A filter and the AI check delete and time out only.
    if (origin !== null && moderation.action === "ban") return "refused";
    const { platform } = moderation;
    const config: Config | null = await this.load(Date.now(), true);
    const ready: ModerationResult | { config: Config; connection: Connection } = moderationReady(
      config,
      await this.deps.connection(platform),
      moderation,
      origin,
    );
    if (typeof ready === "string") return ready;
    const { connection } = ready;
    let used: { connectionId: string; updatedAt: number } | null = null;
    try {
      const tokens: StoredTokens = await this.deps.freshTokens(platform, connection);
      used = { connectionId: connection.id, updatedAt: tokens.updatedAt };
      const liveChatId: string | null = platform === "youtube" ? await this.deps.liveChatId() : null;
      if (platform === "youtube" && moderation.action !== "delete" && liveChatId === null) return "no_chat";
      // The token refresh and the read of the live chat can take long: in that time a disconnect, a reconnect, a
      // suspension or a 429 can come.
      const changed: ModerationResult | null = this.changedBeforeCall(
        platform,
        connection.id,
        await this.deps.connection(platform),
      );
      if (changed !== null) return changed;
      if (platform === "youtube" && !(await this.spendModeration(ready.config.streamerId, moderation, origin)))
        return "paused";
      await moderateChat(this.deps.env, {
        moderation,
        channelId: connection.externalId,
        accessToken: tokens.accessToken,
        liveChatId,
      });
      // Kick sends no event for a delete: without this, the message stays in Live, the dock and the overlay.
      if (moderation.action === "delete" && !PLATFORM_CAPABILITIES[platform].delete)
        this.deps.deleted(platform, moderation.messageId);
      return "done";
    } catch (error: unknown) {
      return this.moderationFailed(moderation, error, used);
    }
  }

  /**
   * The automatic filters (docs/chat-bot.md#automatic-filters): a live message of a viewer that breaks a filter that
   * is on gets the action of the filter, through the same moderation as a click in Live chat. The check uses the
   * copy of the settings; the moderation reads them again from D1, so a filter that the owner just turned off stops
   * it. Each platform takes at most AUTO_ACTIONS_MAX actions in AUTO_ACTION_WINDOW_MS. An action that the platform
   * took gets an audit row with the platform, the filter and the length, never the text or the viewer.
   */
  /**
   * The automatic filters first: they cost nothing. A message that a filter acts on needs no AI check, and gives its
   * check back to the budget. Then the AI check, for a message that got a hold (`checked`).
   */
  private async screen(event: ActivityChat, checked: boolean, now: number): Promise<void> {
    if (await this.filter(event, now)) {
      if (checked) this.budget.give(now);
      return;
    }
    if (checked) await this.aiCheck(event, now);
  }

  /** True when a filter that is on found the message: the filter acted on it (or its cap stopped it). */
  private async filter(event: ActivityChat, now: number): Promise<boolean> {
    const { platform } = event;
    const config: Config | null = await this.load(now);
    if (!botPlatform(platform) || !config?.settings.moderation[platform]) return false;
    const scopes: string[] | undefined = config.scopes[platform];
    if (!scopes || !moderationGranted(platform, scopes)) return false;
    const { filters, blockedWords } = config.settings;
    const filter: ChatFilter | null = brokenFilter(event, filters, Object.keys(blockedWords), this.repeats, now);
    if (filter === null) return false;
    if (!this.autoActionAllowed(platform, now)) {
      this.dropped(platform, "filter_cap", now);
      return true;
    }
    const { action, durationSec } = filters[filter];
    const parsed = chatModerationSchema.safeParse({
      platform,
      messageId: event.messageId,
      userId: event.user.id,
      ...(action === "timeout" ? { action, durationSec } : { action }),
    });
    if (!parsed.success) return true;
    const result: ModerationResult = await this.moderate(parsed.data, filter);
    if (result !== "done" || config.ownerId === null) return true;
    await recordAudit(this.deps.env, chatAuditEntry(config.streamerId, config.ownerId, parsed.data, "filter", filter));
    return true;
  }

  /**
   * The AI check of one message (docs/chat-bot.md#ai-check). The model reads the text. A failure or a timeout fails
   * open: the message shows, and the log has a fixed code. A flag marks the message, so the overlay does not show it
   * and the Live panel lists it, and stores a violation record. With the mode `timeout`, on a platform where
   * moderation is on, the chatbot also deletes the message and times out the sender on the ladder. It never bans.
   */
  private async aiCheck(event: ActivityChat, now: number): Promise<void> {
    const config: Config | null = await this.load(now);
    if (!config?.settings.aiCheck.enabled) {
      // The copy of the settings was not loaded when the message came, and the check is off: nothing was spent.
      this.budget.give(now);
      return;
    }
    const settings = config.settings.aiCheck;
    const category = await classifyChat(this.deps.env.AI, messageText(event), settings, AI_CHECK_TIMEOUT_MS);
    if (category === null || category === "failed") return;
    this.deps.flagged(event.platform, event.messageId, category);
    await this.inChatterTurn(`${event.platform}:${event.user.id}`, () => this.aiAction(event, category, Date.now()));
  }

  /** Runs the work of one viewer after the work of the viewer before it. */
  private inChatterTurn(key: string, work: () => Promise<void>): Promise<void> {
    const before: Promise<void> = this.chatterTurns.get(key) ?? Promise.resolve();
    const turn: Promise<void> = before.then(work, work);
    const settled: Promise<void> = turn.then(
      (): void => undefined,
      (): void => undefined,
    );
    this.chatterTurns.set(key, settled);
    void settled.then((): void => {
      if (this.chatterTurns.get(key) === settled) this.chatterTurns.delete(key);
    });
    return turn;
  }

  /** The action on a flagged message, and its violation record. */
  private async aiAction(event: ActivityChat, category: AiCategory, now: number): Promise<void> {
    const config: Config | null = await this.load(now);
    if (!config) return;
    const { platform } = event;
    const { streamerId, ownerId } = config;
    let decision: "hidden" | "timeout" = "hidden";
    let durationSec: number | null = null;
    const scopes: string[] | undefined = config.scopes[platform];
    const automatic: boolean =
      config.settings.aiCheck.mode === "timeout" &&
      botPlatform(platform) &&
      config.settings.moderation[platform] &&
      scopes !== undefined &&
      moderationGranted(platform, scopes);
    if (automatic && this.autoActionAllowed(platform, now)) {
      // Only the current stream counts: a new stream starts again at the first step.
      const since: number = ladderStart(this.deps.streamStart(now), now);
      const prior: number = await priorViolations(this.deps.env.DB, streamerId, platform, event.user.id, since);
      const length = escalationTimeout(prior);
      const target = { platform, messageId: event.messageId, userId: event.user.id };
      const removal = chatModerationSchema.safeParse({ ...target, action: "delete" });
      const timeout = chatModerationSchema.safeParse({ ...target, action: "timeout", durationSec: length });
      if (removal.success && timeout.success) {
        await this.moderate(removal.data, "ai");
        if ((await this.moderate(timeout.data, "ai")) === "done") {
          decision = "timeout";
          durationSec = length;
          if (ownerId !== null)
            await recordAudit(
              this.deps.env,
              chatAuditEntry(streamerId, ownerId, timeout.data, "ai", null, { category, prior }),
            );
        }
      }
    } else if (automatic) this.dropped(platform, "filter_cap", now);
    await recordViolation(this.deps.env.DB, {
      streamerId,
      platform,
      userId: event.user.id,
      displayName: event.user.displayName || event.user.login || "",
      messageId: event.messageId,
      category,
      decision,
      durationSec,
      createdAt: now,
    });
  }

  /** The mark of a permanent ban: the viewer leaves the naughty list. Nothing is written for a viewer without one. */
  private async banned(platform: ActivityPlatform, userId: string, now: number): Promise<void> {
    const streamerId: string | undefined = this.deps.streamerId();
    if (streamerId === undefined) return;
    await banMarkStatement(this.deps.env.DB, streamerId, platform, userId, now).run();
  }

  /** Counts an automatic action on the platform, or false when the platform had AUTO_ACTIONS_MAX of them just now. */
  private autoActionAllowed(platform: ActivityPlatform, now: number): boolean {
    const recent: number[] = (this.autoActions.get(platform) ?? []).filter(
      (at: number): boolean => now - at < AUTO_ACTION_WINDOW_MS,
    );
    const allowed: boolean = recent.length < AUTO_ACTIONS_MAX;
    if (allowed) recent.push(now);
    this.autoActions.set(platform, recent);
    return allowed;
  }

  /** What stops a moderation just before its call: another connection, a new authorization, a suspension, a 429. */
  private changedBeforeCall(
    platform: ActivityPlatform,
    connectionId: string,
    current: Connection | null,
  ): ModerationResult | null {
    if (current?.id !== connectionId || current.status === "needs_reauth") return "reconnect";
    if (current.suspended) return "unavailable";
    return (this.blockedUntil.get(platform) ?? 0) > Date.now() ? "rate" : null;
  }

  /**
   * Spends the YouTube units of a moderation, up to YOUTUBE_LOW_BUDGET_SHARE of each budget. An automatic action also
   * spends YOUTUBE_FILTER_POOL, as viewers set its pace. False: none left.
   */
  private async spendModeration(
    streamerId: string,
    moderation: ChatModeration,
    origin: ModerationOrigin,
  ): Promise<boolean> {
    const units: number = moderation.action === "delete" ? YOUTUBE_DELETE_UNITS : YOUTUBE_BAN_UNITS;
    const pool = origin === null ? null : YOUTUBE_FILTER_POOL;
    const spent = await spendYoutubeQuota(
      this.deps.env.DB,
      streamerId,
      units,
      Date.now(),
      YOUTUBE_LOW_BUDGET_SHARE,
      pool,
    );
    return spent !== null;
  }

  /**
   * A refused moderation. A refused token marks the connection, as for a post, unless a reconnect or a refresh stored
   * other tokens in the meantime. A 429 stops posts and moderation on the platform for RATE_LIMIT_WAIT_MS. A 400 or
   * a 403 is the platform's refusal of this action (for example the sender is a moderator): the authorization stays.
   */
  private async moderationFailed(
    moderation: ChatModeration,
    error: unknown,
    used: { connectionId: string; updatedAt: number } | null,
  ): Promise<ModerationResult> {
    const { platform, action } = moderation;
    if (error instanceof ReauthRequired) {
      const connection: Connection | null = await this.deps.connection(platform);
      if (connection && !(used !== null && (await this.superseded(platform, connection, used))))
        await this.deps.setStatus(platform, connection, "needs_reauth", "authorization_revoked");
      return "reconnect";
    }
    const status: number | null = error instanceof ProviderError ? error.status : null;
    console.warn("chat_moderation_failed", {
      platform,
      action,
      status,
      cause: status === null ? errorName(error) : null,
    });
    if (status === 429) {
      this.blockedUntil.set(platform, Date.now() + RATE_LIMIT_WAIT_MS);
      return "rate";
    }
    if (status === 400 || status === 403) return "refused";
    return status === 404 ? "gone" : "failed";
  }

  // Timers ----------------------------------------------------------------------------------------------------------

  /** Runs the timers once. A second call during a run waits for that run. */
  /** One run of the timers at a time. A run that failed plans nothing: the next message or alarm runs them again. */
  private runTimers(): Promise<void> {
    this.running ??= this.timerRun(Date.now())
      .catch((error: unknown): void => {
        this.nextDueAt = null;
        console.warn("chat_bot_timers_failed", { cause: errorName(error) });
      })
      .finally((): void => {
        this.running = null;
      });
    return this.running;
  }

  /** The marks of the timers. After a start, each mark counts the messages from the start. */
  private async readMarks(): Promise<Map<string, TimerMark>> {
    if (this.marks) return this.marks;
    const wipes: number = this.wipes;
    const stored: Record<string, number> = (await this.deps.storage.get<Record<string, number>>(TIMER_MARKS_KEY)) ?? {};
    const marks = new Map<string, TimerMark>();
    for (const [key, at] of Object.entries(stored)) {
      // The messages before the start are unknown: each message since the start counts, also the first ones.
      marks.set(key, { at, heard: 0 });
    }
    // A wipe during the read deleted the storage: its marks are not kept.
    if (wipes !== this.wipes) return marks;
    this.marks ??= marks;
    return this.marks;
  }

  /**
   * Posts each timer that is due on each platform where it may post: its interval passed since its last post there,
   * and the viewers there sent at least TIMER_MESSAGES_MIN messages since then. A timer that starts (a new timer, or
   * one that the owner turned on) waits one interval first. The mark of a post is set before the post waits, so two
   * runs cannot post one timer twice, and moves to the real send (markSent). Then the alarm is set to the next timer.
   */
  private async timerRun(now: number): Promise<void> {
    const epoch: number = this.epoch;
    const wipes: number = this.wipes;
    const config: Config | null = await this.load(now);
    const marks: Map<string, TimerMark> = await this.readMarks();
    if (wipes !== this.wipes || !config) return;
    const plan: TimerPlan = { next: Number.POSITIVE_INFINITY, waiting: false, changed: false, seen: new Set<string>() };
    for (const [id, timer] of Object.entries(config.settings.timers))
      for (const platform of CHANNEL_PLATFORMS)
        this.planTimer({ config, epoch, id, timer, platform, marks, now }, plan);
    if (!(await this.saveMarks(marks, plan, wipes))) return;
    // A change of the settings during the run plans again at the next message or alarm.
    if (epoch !== this.epoch) return;
    this.nextDueAt = plan.next;
    this.waiting = plan.waiting;
    if (Number.isFinite(plan.next)) await this.deps.schedule(plan.next);
  }

  /** Plans one timer on one platform: it starts, waits for its interval or for messages, or posts now. */
  private planTimer(step: TimerStep, plan: TimerPlan): void {
    const { config, id, timer, platform, marks, now } = step;
    if (!this.timerAllowed(config, platform, id, timer.message)) return;
    const key = `${id}:${platform}`;
    plan.seen.add(key);
    const heard: number = this.heard.get(platform) ?? 0;
    const stored: TimerMark | undefined = marks.get(key);
    const interval: number = timer.intervalMin * 60_000;
    // A mark from before the timer started (the owner turned it off and on again) does not count.
    if (!stored || stored.at < timer.startedAt) {
      marks.set(key, { at: now, heard });
      plan.changed = true;
      plan.next = Math.min(plan.next, now + interval);
      return;
    }
    if (now < stored.at + interval) {
      plan.next = Math.min(plan.next, stored.at + interval);
      return;
    }
    if (heard - stored.heard < TIMER_MESSAGES_MIN) {
      plan.waiting = true;
      return;
    }
    marks.set(key, { at: now, heard });
    plan.changed = true;
    plan.next = Math.min(plan.next, now + interval);
    this.postTimer(step);
  }

  /**
   * Starts the post of a timer. The timer must be the same when the post goes out: a new message, interval or start
   * (the owner turned it off and on again) while the post waited drops the post, and the timer waits its interval.
   */
  private postTimer({ config, epoch, id, timer, platform }: TimerStep): void {
    const { message, intervalMin, startedAt } = timer;
    const key = `${id}:${platform}`;
    const wipes: number = this.wipes;
    this.track(
      this.deliver({
        platform,
        epoch,
        streamerId: config.streamerId,
        still: (current: Config): boolean => {
          const latest: ChatBotTimer | undefined = current.settings.timers[id];
          return (
            this.timerAllowed(current, platform, id, message) &&
            latest?.intervalMin === intervalMin &&
            latest.startedAt === startedAt
          );
        },
        text: (): Promise<string> => Promise.resolve(safeReply(message)),
        replyTo: null,
        // A timer is the owner's own post: it spends no viewer pool.
        pool: null,
        sending: (): Promise<void> => this.markSent(key, platform, wipes),
      }),
    );
  }

  /**
   * The post of a timer goes out now. Its mark moved when the post was queued, so a second run cannot post it twice.
   * The post can wait (for a token refresh or the post before it), so the mark moves again to the real send: the
   * interval and the count of viewer messages start from it. A post that is dropped keeps the mark of its queue.
   */
  private async markSent(key: string, platform: ActivityPlatform, wipes: number): Promise<void> {
    const marks: Map<string, TimerMark> | null = this.marks;
    if (!marks?.has(key) || wipes !== this.wipes) return;
    marks.set(key, { at: Date.now(), heard: this.heard.get(platform) ?? 0 });
    await this.deps.storage.put(TIMER_MARKS_KEY, Object.fromEntries([...marks].map(([name, mark]) => [name, mark.at])));
  }

  /**
   * Drops the marks of a timer that the owner removed or turned off, and of a platform where it may not post: they
   * start again later. Then stores the marks when they changed. False when a wipe overtook the run.
   */
  private async saveMarks(marks: Map<string, TimerMark>, plan: TimerPlan, wipes: number): Promise<boolean> {
    for (const key of marks.keys()) {
      if (plan.seen.has(key)) continue;
      marks.delete(key);
      plan.changed = true;
    }
    if (!plan.changed) return true;
    const stored: Record<string, number> = Object.fromEntries([...marks].map(([key, mark]) => [key, mark.at]));
    if (wipes !== this.wipes) return false;
    await this.deps.storage.put(TIMER_MARKS_KEY, stored);
    return true;
  }

  /**
   * Runs the post after the posts of the platform that wait before it, and at least POST_GAP_MS after the last one
   * that the platform got. Two commands that waited for one token refresh thus still post one second apart.
   */
  private inTurn(platform: ActivityPlatform, post: () => Promise<void>): Promise<void> {
    const before: Promise<void> = this.sending.get(platform) ?? Promise.resolve();
    const turn: Promise<void> = before.then(async (): Promise<void> => {
      const wait: number = (this.sentAt.get(platform) ?? -Infinity) + POST_GAP_MS - Date.now();
      if (wait > 0)
        await new Promise<void>((resolve): void => {
          setTimeout(resolve, wait);
        });
      this.sentAt.set(platform, Date.now());
      await post();
    });
    // The next post waits for this one to end, also when it fails: its own caller handles the failure.
    const settled: Promise<void> = turn.then(
      (): void => undefined,
      (): void => undefined,
    );
    this.sending.set(platform, settled);
    void settled.then((): void => {
      if (this.sending.get(platform) === settled) this.sending.delete(platform);
    });
    return turn;
  }

  private postAllowed(platform: ActivityPlatform, now: number): boolean {
    if ((this.blockedUntil.get(platform) ?? 0) > now) return false;
    return now - (this.postedAt.get(platform) ?? -Infinity) >= POST_GAP_MS;
  }

  private markViewer(key: string, now: number): void {
    this.viewers.delete(key);
    this.viewers.set(key, now + VIEWER_COOLDOWN_MS);
    if (this.viewers.size <= VIEWERS_MAX) return;
    for (const [name, until] of this.viewers) if (until <= now) this.viewers.delete(name);
    // Still full: the oldest marks go first (a Map keeps the order of insertion).
    for (const name of this.viewers.keys()) {
      if (this.viewers.size <= VIEWERS_MAX) break;
      this.viewers.delete(name);
    }
  }

  /** Handles a failed answer. Each wait starts when the failure arrives: the answer can take long before its post. */
  private async failed(
    platform: ActivityPlatform,
    error: unknown,
    used: { connectionId: string; updatedAt: number } | null,
  ): Promise<void> {
    const now: number = Date.now();
    if (error instanceof ReauthRequired) {
      const connection: Connection | null = await this.deps.connection(platform);
      if (!connection || (used !== null && (await this.superseded(platform, connection, used)))) return;
      await this.deps.setStatus(platform, connection, "needs_reauth", "authorization_revoked");
      return;
    }
    const status: number | null = error instanceof ProviderError ? error.status : null;
    if (status === 429) this.blockedUntil.set(platform, now + RATE_LIMIT_WAIT_MS);
    // The platform refuses posts with this authorization: the card asks for a reconnect, which asks again.
    if (status === 403 && platform !== "youtube" && used !== null) await this.forgetPostScopes(platform, used);
    console.warn("chat_bot_post_failed", { platform, status, cause: status === null ? errorName(error) : null });
    if (status !== 429 && status !== 403) this.dropped(platform, "failed", now);
  }

  /**
   * True when a reconnect or a refresh stored other tokens while the post was in flight. The platform refused the
   * token of the post, which is no longer the token of the connection: the current authorization stays. When the
   * check itself fails, the current authorization also stays: a later post that fails checks again.
   */
  private async superseded(
    platform: ActivityPlatform,
    connection: Connection,
    used: { connectionId: string; updatedAt: number },
  ): Promise<boolean> {
    if (connection.id !== used.connectionId) return true;
    try {
      return (await this.deps.freshTokens(platform, connection)).updatedAt !== used.updatedAt;
    } catch (error: unknown) {
      // The stored tokens are refused too: the connection needs a new authorization.
      if (error instanceof ReauthRequired) return false;
      console.warn("chat_bot_check_failed", { platform, cause: errorName(error) });
      return true;
    }
  }

  /**
   * Takes the scopes of posting out of the stored connection, so its posting state is `reconnect`. A reconnect during
   * the post stored a new authorization with its own scopes: the refusal of the old token changes nothing. The update
   * also needs the scopes that it read, so a reconnect between the read and the write keeps its scopes.
   */
  private async forgetPostScopes(
    platform: ActivityPlatform,
    used: { connectionId: string; updatedAt: number },
  ): Promise<void> {
    const connection: Connection | null = await this.deps.connection(platform);
    if (!connection || (await this.superseded(platform, connection, used))) return;
    const { DB } = this.deps.env;
    const row = await DB.prepare("SELECT scopes FROM channel_connections WHERE id=?")
      .bind(connection.id)
      .first<{ scopes: string }>();
    if (!row) return;
    const kept: string = row.scopes
      .split(" ")
      .filter((scope: string): boolean => !POST_SCOPES[platform].includes(scope))
      .join(" ");
    await DB.prepare("UPDATE channel_connections SET scopes=? WHERE id=? AND scopes=?")
      .bind(kept, connection.id, row.scopes)
      .run();
    this.configChanged();
  }

  /** Logs a command that got no answer, at most one time each minute for each platform and reason. */
  private dropped(platform: ActivityPlatform, reason: DropReason, now: number): void {
    const key = `${platform}:${reason}`;
    if (now - (this.loggedAt.get(key) ?? -Infinity) < DROP_LOG_MS) return;
    this.loggedAt.set(key, now);
    console.warn("chat_bot_dropped", { platform, reason });
  }
}

/**
 * The settings and the connection of a moderation that can start, or why it stops: moderation off, an authorization
 * without its scopes, a connection that needs a new authorization, a suspended page, or a message of the streamer. An
 * automatic action also stops when the owner turned its filter off, or the AI check or its automatic timeout.
 * The platforms refuse the last one too, but a click on it must not cost YouTube units.
 */
export function moderationReady(
  config: Config | null,
  connection: Connection | null,
  moderation: ChatModeration,
  origin: ModerationOrigin,
): ModerationResult | { config: Config; connection: Connection } {
  const { platform } = moderation;
  // Automation never bans.
  if (origin !== null && moderation.action === "ban") return "refused";
  if (!botPlatform(platform) || !config?.settings.moderation[platform]) return "off";
  // An automatic action also needs its filter, or the AI check with its automatic timeout, still on.
  if (origin === "ai" && !(config.settings.aiCheck.enabled && config.settings.aiCheck.mode === "timeout")) return "off";
  if (origin !== null && origin !== "ai" && !config.settings.filters[origin].enabled) return "off";
  const scopes: string[] | undefined = config.scopes[platform];
  if (!scopes || !moderationGranted(platform, scopes)) return "reconnect";
  if (!connection || connection.status === "needs_reauth") return "reconnect";
  if (connection.suspended) return "unavailable";
  return moderation.userId === connection.externalId ? "own" : { config, connection };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}
