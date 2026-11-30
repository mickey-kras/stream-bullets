import type { AppEnv } from "../env";
import type { ActivityChat, ActivityEvent, ActivityPlatform, ChannelStatus, ChannelStatusCode } from "../lib/activity";
import {
  POST_SCOPES,
  VIEWER_COOLDOWN_MS,
  builtinCommand,
  commandName,
  postGranted,
  type ChatBotCommand,
  type ChatBotSettings,
} from "../lib/chat-bot";
import { commandAnswer } from "./chat-bot-answers.server";
import { postChat } from "./chat-bot-send.server";
import { readChatBotSettings } from "./chat-bot.server";
import { YOUTUBE_LOW_BUDGET_SHARE, YOUTUBE_POST_UNITS, spendYoutubeQuota } from "./channel-ingest-limits";
import type { Connection } from "./channel-ingest-state";
import { ProviderError, ReauthRequired } from "./channel-providers.server";
import { channelsOff, type StoredTokens } from "./channel-tokens.server";

/**
 * The chatbot of one page (issue #1044, docs/chat-bot.md), inside the page's ChannelIngest object. It answers the
 * built-in commands in live chat messages, as the streamer's own account, on each platform where the owner turned
 * posting on and the authorization allows it. A message from a reconnect snapshot, or one sent before the live
 * window, is not live and runs nothing.
 *
 * The waits are in memory: a command waits its cooldown on each platform, one viewer gets one answer to one command
 * in VIEWER_COOLDOWN_MS, and each platform takes at most one post each POST_GAP_MS. With the three commands and the
 * shortest cooldown, a platform gets at most 18 posts in 30 seconds: less than the 20 that Twitch allows a sender who
 * is not a moderator. An eviction of the object forgets the waits: the next command after it can answer at once.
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
}

interface Config {
  streamerId: string;
  settings: ChatBotSettings;
  handle: string | null;
  /** The stored scopes of each connection. Missing: no connection. */
  scopes: Partial<Record<ActivityPlatform, string[]>>;
  at: number;
}

type DropReason = "rate" | "quota" | "failed";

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

  constructor(private readonly deps: ChatBotDeps) {}

  /** A live chat message with a built-in command starts its answer. Everything else does nothing. */
  receive(event: ActivityEvent, now: number = Date.now()): void {
    if (event.kind !== "chat" || !event.live) return;
    // The test deployment and a feed that is off post nothing (docs/test-environment.md).
    if (this.deps.env.APP_ENV === "test" || channelsOff(this.deps.env)) return;
    const command: ChatBotCommand | null = builtinCommand(commandName(event.text));
    if (command === null) return;
    const task: Promise<void> = this.answer(event, command, now).finally((): void => {
      this.work.delete(task);
    });
    this.work.add(task);
    this.deps.waitUntil(task);
  }

  /** The settings, a connection, or its scopes changed: the next command reads them again. */
  configChanged(): void {
    this.epoch += 1;
    this.config = null;
  }

  /** Waits for the answers in flight (tests). */
  async settled(): Promise<void> {
    while (this.work.size > 0) await Promise.allSettled(this.work);
  }

  /** Forgets the waits: the page went away. */
  wipe(): void {
    this.configChanged();
    this.cooldowns.clear();
    this.viewers.clear();
    this.postedAt.clear();
    this.sentAt.clear();
    this.blockedUntil.clear();
  }

  private async load(now: number): Promise<Config | null> {
    if (this.config && now - this.config.at < CONFIG_TTL_MS) return this.config;
    const streamerId: string | undefined = this.deps.streamerId();
    if (streamerId === undefined) return null;
    const epoch: number = this.epoch;
    const { DB } = this.deps.env;
    const [settings, rows, page] = await Promise.all([
      readChatBotSettings(DB, streamerId),
      DB.prepare("SELECT platform, scopes FROM channel_connections WHERE streamer_id=?")
        .bind(streamerId)
        .all<{ platform: ActivityPlatform; scopes: string }>(),
      DB.prepare("SELECT handle FROM streamers WHERE id=?").bind(streamerId).first<{ handle: string }>(),
    ]);
    const config: Config = {
      streamerId,
      settings,
      handle: page?.handle ?? null,
      scopes: Object.fromEntries(rows.results.map((row) => [row.platform, row.scopes.split(" ")])),
      at: now,
    };
    if (epoch === this.epoch) this.config = config;
    return config;
  }

  /** The owner turned posting and the command on for the platform, and the authorization allows posting. */
  private allowed(
    config: Config | null,
    platform: ActivityPlatform,
    command: ChatBotCommand,
  ): config is Config & { handle: string } {
    const scopes: string[] | undefined = config?.scopes[platform];
    if (!config?.handle || !config.settings.platforms[platform] || !scopes || !postGranted(platform, scopes))
      return false;
    return config.settings.builtins[command].enabled;
  }

  /**
   * Whether the answer still goes out, just before its send. The answer can wait for a token refresh, a database
   * read, or the post before it. In that time the owner can turn posting off, a reconnect or a disconnect can change
   * the connection, an admin can suspend the page, and the platform can ask to wait after a 429. Each of them stops
   * the answer.
   */
  private async readyToSend(
    epoch: number,
    platform: ActivityPlatform,
    command: ChatBotCommand,
    connectionId: string,
  ): Promise<boolean> {
    if ((this.blockedUntil.get(platform) ?? 0) > Date.now()) {
      this.dropped(platform, "rate", Date.now());
      return false;
    }
    if (this.epoch !== epoch && !this.allowed(await this.load(Date.now()), platform, command)) return false;
    const current: Connection | null = await this.deps.connection(platform);
    return current?.id === connectionId && current.status !== "needs_reauth" && !current.suspended;
  }

  private async answer(event: ActivityChat, command: ChatBotCommand, now: number): Promise<void> {
    const epoch: number = this.epoch;
    const config: Config | null = await this.load(now);
    const platform: ActivityPlatform = event.platform;
    if (!this.allowed(config, platform, command)) return;
    // No await between the checks and the marks: two messages at one time cannot both pass.
    const commandKey = `${platform}:${command}`;
    const viewerKey = `${platform}:${event.user.id}:${command}`;
    if ((this.cooldowns.get(commandKey) ?? 0) > now || (this.viewers.get(viewerKey) ?? 0) > now) return;
    if (!this.postAllowed(platform, now)) return this.dropped(platform, "rate", now);
    this.cooldowns.set(commandKey, now + config.settings.builtins[command].cooldownSec * 1000);
    this.markViewer(viewerKey, now);
    this.postedAt.set(platform, now);
    const { streamerId } = config;
    let used: { connectionId: string; updatedAt: number } | null = null;
    try {
      const connection: Connection | null = await this.deps.connection(platform);
      if (!connection || connection.status === "needs_reauth" || connection.suspended) return;
      const text: string = await commandAnswer(this.deps.env, command, { streamerId, handle: config.handle }, now);
      const tokens: StoredTokens = await this.deps.freshTokens(platform, connection);
      used = { connectionId: connection.id, updatedAt: tokens.updatedAt };
      const liveChatId: string | null = platform === "youtube" ? await this.deps.liveChatId() : null;
      await this.inTurn(platform, async (): Promise<void> => {
        if (!(await this.readyToSend(epoch, platform, command, connection.id))) return;
        // The units go only for a post that is sent: an answer dropped before its send costs nothing.
        if (platform === "youtube" && liveChatId !== null) {
          const at: number = Date.now();
          const spent = await spendYoutubeQuota(
            this.deps.env.DB,
            streamerId,
            YOUTUBE_POST_UNITS,
            at,
            YOUTUBE_LOW_BUDGET_SHARE,
          );
          if (spent === null) return this.dropped(platform, "quota", at);
        }
        await postChat(this.deps.env, {
          platform,
          channelId: connection.externalId,
          accessToken: tokens.accessToken,
          text,
          replyTo: platform === "youtube" ? null : event.messageId,
          liveChatId,
        });
      });
    } catch (error: unknown) {
      await this.failed(platform, error, used);
    }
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

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}
