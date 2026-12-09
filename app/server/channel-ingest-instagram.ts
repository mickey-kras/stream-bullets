import nodeCrypto from "node:crypto";
import type { ActivityEvent } from "../lib/activity";
import { earliestAt } from "./alert-host";
import type { YoutubeHost } from "./channel-ingest-youtube";
import type { Connection } from "./channel-ingest-state";
import { BACKOFF_MAX_MS, BACKOFF_MIN_MS } from "./channel-ingest-limits";
import { instagramLiveComments } from "./channel-instagram.server";
import { instagramEvents } from "./channel-normalize";
import { ProviderError, ReauthRequired } from "./channel-providers.server";
import { channelsOff } from "./channel-tokens.server";

/**
 * The poll of the comments of an Instagram live video (docs/channel-connections.md#instagram-connection). It runs only while a
 * consumer listens, as the YouTube poll does. Instagram sends no live signals: the session recorder ignores it.
 */

/** The wait between polls while the account is live, and while it is not. */
export const INSTAGRAM_LIVE_POLL_MS = 10_000;
export const INSTAGRAM_IDLE_POLL_MS = 60_000;
/** The wait after Meta answers with a rate limit. */
export const INSTAGRAM_RATE_WAIT_MS = 5 * 60_000;
/**
 * A poll reads the newest 50 comments again. A comment is new when the last poll did not read it, and it is at most
 * this much older than the newest comment that a poll read: a late comment still comes in, an old one never again.
 */
const CURSOR_OVERLAP_MS = 60_000;

interface InstagramState {
  /** No poll runs before this time. */
  nextPollAt: number;
  backoffMs: number;
  /** The time of the newest comment that a poll read. */
  cursor: number;
  /** The comment ids that the last poll read. */
  recent: string[];
}

const NEW_STATE: InstagramState = { nextPollAt: 0, backoffMs: 0, cursor: 0, recent: [] };

export class InstagramPoller {
  constructor(private readonly host: YoutubeHost) {}

  /** A consumer listens or a connect succeeded: the poll starts, but never earlier than a wait. */
  async start(now: number): Promise<void> {
    const connection = await this.host.connection("instagram");
    if (!connection || connection.status === "needs_reauth" || connection.suspended) return;
    const state = (await this.host.storage.get<InstagramState>("instagram")) ?? NEW_STATE;
    await this.host.schedule(Math.max(now, state.nextPollAt));
  }

  /** One poll, when one is due. Returns the wait before the next one, or null for none. */
  async poll(now: number): Promise<number | null> {
    const { env, storage } = this.host;
    if (channelsOff(env) || this.host.streamerId() === undefined || !this.host.listening()) return null;
    const connection = await this.host.connection("instagram");
    if (!connection || connection.status === "needs_reauth" || connection.suspended) return null;
    const state: InstagramState = { ...NEW_STATE, ...(await storage.get<InstagramState>("instagram")) };
    if (now < state.nextPollAt) return state.nextPollAt - now;
    // A disconnect or close that runs during the poll bumps the generation: the poll then writes nothing.
    const generation = this.host.generation("instagram") ?? 0;
    const stale = (): boolean => (this.host.generation("instagram") ?? 0) !== generation;
    let next: number;
    try {
      next = await this.read(connection, state, now, stale);
      state.backoffMs = 0;
      if (stale()) return null;
      if (connection.status !== "active") await this.host.setStatus("instagram", connection, "active", null);
    } catch (error: unknown) {
      if (stale()) return null;
      next = await this.failed(connection, state, error);
    }
    if (stale()) return null;
    state.nextPollAt = next >= 0 ? now + next : 0;
    await storage.put("instagram", state);
    return next >= 0 ? next : null;
  }

  private async read(
    connection: Connection,
    state: InstagramState,
    now: number,
    stale: () => boolean,
  ): Promise<number> {
    const tokens = await this.host.freshTokens("instagram", connection);
    const live = await instagramLiveComments(tokens.accessToken, connection.externalId);
    if (live === null || stale()) return INSTAGRAM_IDLE_POLL_MS;
    const events: ActivityEvent[] = instagramEvents(live.comments, connection.externalId, now).filter(
      (event: ActivityEvent): boolean =>
        event.kind === "chat" &&
        !state.recent.includes(event.messageId) &&
        (event.sentAt === null || event.sentAt >= state.cursor - CURSOR_OVERLAP_MS),
    );
    if (!(await this.host.alertsReady(earliestAt(events, now)))) throw new Error("alerts_unavailable");
    if (stale()) return INSTAGRAM_LIVE_POLL_MS;
    this.host.ingest(events, now);
    state.recent = live.comments.map((comment) => comment.id);
    for (const event of events)
      if (event.kind === "chat" && event.sentAt !== null) state.cursor = Math.max(state.cursor, event.sentAt);
    if (events.length > 0) await this.host.touch("instagram", connection, now);
    return INSTAGRAM_LIVE_POLL_MS;
  }

  private async failed(connection: Connection, state: InstagramState, error: unknown): Promise<number> {
    if (error instanceof ReauthRequired) {
      await this.host.setStatus("instagram", connection, "needs_reauth", "authorization_revoked");
      return -1;
    }
    if (error instanceof ProviderError && error.reason === "rate_limited") {
      console.warn("channel_rate_limited", { platform: "instagram" });
      return INSTAGRAM_RATE_WAIT_MS;
    }
    console.error("channel_poll_failed", {
      platform: "instagram",
      cause: error instanceof Error ? error.name : "unknown",
    });
    state.backoffMs = Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, state.backoffMs * 2));
    return nodeCrypto.randomInt(Math.ceil(state.backoffMs / 2), state.backoffMs + 1);
  }
}
