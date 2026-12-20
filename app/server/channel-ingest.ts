import { DurableObject } from "cloudflare:workers";
import type { AppEnv } from "../env";
import { CHANNEL_PLATFORMS } from "../../db/enums";
import { z } from "zod";
import {
  activityEventSchema,
  CHANNEL_STATUS_CODES,
  feedEvents,
  isStreamSignal,
  isSupport,
  type ActivityEvent,
  type ActivityPlatform,
  type ChannelStatus,
  type ChannelStatusCode,
  type IngestEvent,
} from "../lib/activity";
import { banKey, eventForBroadcast, snapshotEvents, snapshotMessage, withoutSupport } from "./channel-ingest-events";
import { ReauthRequired, refreshTokens, revokeToken, unsubscribe } from "./channel-providers.server";
import { ChannelSubscriptions } from "./channel-ingest-subscriptions";
import { InstagramPoller } from "./channel-ingest-instagram";
import { YoutubePoller, type YoutubeHost } from "./channel-ingest-youtube";
import { channelsOff, loadTokens, replaceTokens, type StoredTokens, TokensUnreadable } from "./channel-tokens.server";
import { sampleChatAt, sampleSupportAt } from "../lib/chat-feed";
import { validateTestEnvironment } from "./test-environment-config";
import { EVENTS, ID_SQL, SUPPORT, nextExpiry, type IdTable } from "./channel-ingest-sql";
import { type PlaygroundHost, playgroundOf } from "./playground-host";
import { type AlertHost, alertsOf, earliestAt } from "./alert-host";
import { type SessionHost, sessionsOf } from "./session-host";
import { followAnswerRanges } from "./answer-ranges.server";
import { tipEventSchema } from "../lib/tips";
import { ChatBotHost } from "./chat-bot-host";
import { chatModerationSchema, chatReleaseSchema } from "../lib/chat-moderation";
import type { AiFlag } from "../lib/chat-ai-check";
import { type PublishDeps, publishRequestSchema, publishRequested } from "./schedule-publish-host";
import { detached } from "../lib/detached";
import { keyRevokes, keyTags, outputInBody, socketKey, type SocketKey } from "./room-connections";
import { grantShared, pageSuspended, readConnection, type Connection } from "./channel-ingest-state";
import {
  SNAPSHOT_SIZE,
  SNAPSHOT_MAX_AGE_MS,
  SUPPORT_SNAPSHOT_SIZE,
  SEEN_TTL_MS,
  SEEN_MAX,
  CONNECTION_READS,
  CONNECTION_CACHE_MS,
  MAX_DELIVERY_EVENTS,
  CLEANUP_INTERVAL_MS,
  MAX_SOCKETS,
  HEALTH_INTERVAL_MS,
  REFRESH_MARGIN_MS,
  Admissions,
} from "./channel-ingest-limits";

/**
 * One per page (`idFromName(streamerId)`): the single ingestion point for the page's connected channels, shared by
 * every activity consumer (docs/channel-connections.md). It deduplicates deliveries, bounds the admission rate,
 * keeps a short reconnect snapshot, removes moderated messages from it, polls YouTube live chat while a consumer
 * listens, and refreshes provider tokens. Requests to the object can interleave while one waits for a fetch, so
 * one in-memory promise per connection serializes refreshes, and the stored row is replaced only by
 * compare-and-set.
 */

const STREAMER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROUTES: Readonly<Record<string, "GET" | "POST">> = {
  "/subscribe": "GET",
  "/event": "POST",
  "/connect": "POST",
  "/disconnect": "POST",
  "/status": "POST",
  "/overlay-key": "POST",
  "/page-status": "POST",
  "/close": "POST",
  "/refresh": "POST",
  "/reconcile": "POST",
  "/playground": "POST",
  "/playground-config": "POST",
  "/alerts": "POST",
  "/alert-credit": "POST",
  "/tip": "POST",
  "/alert-latest": "POST",
  "/goal-count": "POST",
  "/test-chat": "POST",
  "/upcoming": "POST",
  "/session-forget": "POST",
  "/chat-bot-config": "POST",
  "/chat-moderate": "POST",
  "/chat-release": "POST",
  "/publish": "POST",
  "/live-video": "POST",
};

function reply(message: string, status: number): Response {
  return Response.json({ error: message }, { status, headers: { "Cache-Control": "no-store" } });
}

export class ChannelIngest extends DurableObject<AppEnv> {
  private streamerId: string | undefined;
  private readonly admissions = new Admissions();
  private readonly healthAt = new Map<ActivityPlatform, number>();
  /** The refresh in flight for each connection: a second caller waits for it instead of refreshing again. */
  private readonly refreshes = new Map<string, Promise<StoredTokens>>();
  /** The provider subscriptions: made on connect, and checked and repaired without the owner. */
  private readonly subscriptions: ChannelSubscriptions;
  /** The YouTube live chat poll, with the title refresh and the schedule read. */
  private readonly youtube: YoutubePoller;
  /** The poll of the comments of an Instagram live video. */
  private readonly instagram: InstagramPoller;
  /** Rows in `seen` and `deleted`, so the count limit runs only when a table is over it. */
  private readonly counts = new Map<IdTable, number>();
  /** Connections read from D1, with when they were read. The handlers that change a connection clear it. */
  private readonly connections = new Map<ActivityPlatform, { value: Connection | null; at: number }>();
  /** Counts cache clears. A D1 read that a clear overtook is stale: it is neither cached nor used. */
  private connectionEpoch = 0;
  /** Bumped by disconnect and close, so a YouTube poll that started before them writes nothing after them. */
  private readonly generations = new Map<ActivityPlatform, number>();
  /** Counts page-status calls that found the page suspended, so a subscribe can see one that raced its check. */
  private suspensions = 0;
  /** Counts overlay key changes, so a subscribe with the old key that raced the change is refused. */
  private overlayKeys = 0;
  private readonly playground: PlaygroundHost;
  private readonly alerts: AlertHost;
  /** The stream session recorder (docs/stream-reports.md). */
  private readonly sessions: SessionHost;
  /** The chatbot (docs/chat-bot.md). */
  private readonly chatBot: ChatBotHost;

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    this.playground = playgroundOf(ctx, env, () => this.streamerId, this.scheduleAlarm.bind(this));
    this.alerts = alertsOf(ctx, env, () => this.streamerId, this.scheduleAlarm.bind(this), this.playground);
    this.subscriptions = new ChannelSubscriptions({
      env,
      storage: ctx.storage,
      streamerId: () => this.streamerId,
      listening: () => this.openSockets().length > 0,
      connection: this.connection.bind(this),
      forget: this.forgetConnections.bind(this),
      setStatus: this.setStatus.bind(this),
      freshTokens: this.freshTokens.bind(this),
      generation: (platform: ActivityPlatform) => this.generations.get(platform),
      schedule: this.scheduleAlarm.bind(this),
      acceptedAt: (platform: ActivityPlatform) => this.healthAt.get(platform) ?? 0,
    });
    const pollHost: YoutubeHost = {
      env,
      storage: ctx.storage,
      streamerId: () => this.streamerId,
      listening: () => this.openSockets().length > 0,
      connection: this.connection.bind(this),
      setStatus: this.setStatus.bind(this),
      freshTokens: this.freshTokens.bind(this),
      generation: (platform: ActivityPlatform) => this.generations.get(platform),
      schedule: this.scheduleAlarm.bind(this),
      touch: this.touch.bind(this),
      alertsReady: (since: number) => this.alerts.ready(since),
      ingest: (events: readonly IngestEvent[], now: number): void => this.ingest(this.admitEvents(events, now), now),
    };
    this.youtube = new YoutubePoller(pollHost);
    this.instagram = new InstagramPoller(pollHost);
    this.chatBot = new ChatBotHost({
      env,
      streamerId: () => this.streamerId,
      connection: this.connection.bind(this),
      freshTokens: this.freshTokens.bind(this),
      setStatus: this.setStatus.bind(this),
      liveChatId: () => this.youtube.liveChatId(),
      waitUntil: (work: Promise<unknown>): void => ctx.waitUntil(work),
      storage: ctx.storage,
      schedule: this.scheduleAlarm.bind(this),
      // The owner's own delete: no admission bucket, as for the object's own events.
      deleted: (platform: ActivityPlatform, messageId: string): void => {
        const now: number = Date.now();
        this.ingest([{ kind: "delete", platform, messageId, receivedAt: now }], now);
      },
      flagged: this.flagged.bind(this),
      // The ladder of automatic timeouts counts in the current stream session (docs/chat-bot.md#escalation).
      streamStart: (now: number): number | null => this.sessions.currentStart(now),
    });
    this.sessions = sessionsOf(
      ctx,
      env,
      () => this.streamerId,
      this.scheduleAlarm.bind(this),
      this.connection.bind(this),
      () => this.youtube.liveNow(),
      // The time ranges of the replies on stream start and end with the session.
      (at: number): Promise<void> =>
        this.streamerId === undefined ? Promise.resolve() : followAnswerRanges(env, this.streamerId, at, "stream"),
    );
    detached(
      ctx.blockConcurrencyWhile(async (): Promise<void> => {
        this.streamerId = await ctx.storage.get<string>("streamerId");
        this.createTables();
        this.alerts.load();
        this.sessions.load();
        await this.playground.load();
        await this.chatBot.loadBudget();
      }),
    );
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private createTables(): void {
    const sql = this.ctx.storage.sql;
    EVENTS.create(sql);
    SUPPORT.create(sql);
    // Delivery and chat message ids, for deduplication; and deleted message ids, kept apart so that a burst of
    // new ids can never push them out early.
    for (const table of ["seen", "deleted"] as const) {
      sql.exec(ID_SQL[table].create);
      sql.exec(ID_SQL[table].index);
      this.counts.set(table, sql.exec<{ n: number }>(ID_SQL[table].count).toArray()[0].n);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const streamerId = url.searchParams.get("streamerId");
    const platform = url.searchParams.get("platform");
    if (!this.validStream(streamerId)) return reply("Invalid stream", 400);
    const method = ROUTES[url.pathname];
    if (!method) return reply("Not found", 404);
    if (request.method !== method) return reply("Method not allowed", 405);
    if (this.streamerId === undefined) {
      this.streamerId = streamerId;
      await this.ctx.storage.put("streamerId", streamerId);
    }
    // These requests change a connection or the page: read them from D1 again afterwards.
    if (/^\/(connect|disconnect|status|page-status|close|refresh|reconcile|chat-bot-config)$/.test(url.pathname))
      this.forgetConnections();
    if (url.pathname === "/chat-bot-config") return new Response(null, { status: 204 });
    // Ingestion is off: consumers get `unavailable` and reconnect once it is on again.
    if (channelsOff(this.env)) this.closeSockets("Channels off");
    if (url.pathname === "/subscribe") return this.subscribe(request);
    if (url.pathname === "/test-chat") return this.testChat(url.searchParams.get("sample") === "support");
    if (url.pathname === "/overlay-key") return await this.overlayKeyRevoked(request);
    if (url.pathname === "/page-status") return this.pageStatusChanged();
    if (url.pathname === "/close") return this.closeAll();
    if (url.pathname === "/refresh") return Response.json(await this.youtube.refreshRequested());
    if (url.pathname.startsWith("/chat-")) return this.chatRequest(url.pathname, request);
    if (/^\/(alert|goal-count|playground|tip$|publish$|live-video$)/.test(url.pathname))
      return this.hostRequest(url.pathname, request);
    return this.platformRequest(url.pathname, platform, request);
  }
  /**
   * A request for the alert host or for the playground, a tip, which goes to the alerts too, a publish, or the live
   * YouTube video for the time ranges of a reply.
   */
  private async hostRequest(pathname: string, request: Request): Promise<Response> {
    if (pathname === "/live-video") return Response.json({ videoId: await this.youtube.liveVideoId() });
    if (pathname === "/publish") return this.publish(request);
    if (pathname === "/tip") return this.tip(request);
    if (pathname.startsWith("/alert")) return this.alerts.route(pathname, request, this.ingest.bind(this));
    if (pathname === "/goal-count") return this.alerts.goalCount(request);
    if (pathname === "/playground-config") await this.alerts.layersChanged();
    return this.playground.request(pathname, request);
  }
  private async platformRequest(pathname: string, name: string | null, request: Request): Promise<Response> {
    const platform = CHANNEL_PLATFORMS.find((item: ActivityPlatform): boolean => item === name);
    if (!platform) return reply("Invalid platform", 400);
    if (pathname === "/event") return this.receive(platform, request);
    if (pathname === "/connect") return Response.json(await this.connectChannel(platform));
    if (pathname === "/disconnect") return Response.json(await this.disconnectChannel(platform));
    if (pathname === "/reconcile") return Response.json(await this.subscriptions.requested(platform, Date.now()));
    if (pathname === "/upcoming") return Response.json(await this.youtube.upcomingRequested(platform));
    if (pathname === "/session-forget") return this.sessionForget(platform, request);
    return this.statusChanged(platform, request);
  }

  /** A moderation or a release of the owner in Live chat. */
  private chatRequest(pathname: string, request: Request): Promise<Response> {
    if (pathname === "/chat-release") return this.chatRelease(request);
    return this.chatModerate(request);
  }

  /** A moderation of the owner in Live chat (docs/chat-bot.md#moderation). The Worker checked the owner. */
  private async chatModerate(request: Request): Promise<Response> {
    const parsed = chatModerationSchema.safeParse(await request.json().catch((): null => null));
    if (!parsed.success) return reply("Invalid moderation", 400);
    return Response.json({ result: await this.chatBot.moderate(parsed.data) });
  }

  /**
   * The owner released a message that the AI check flagged ("Not a problem", docs/chat-bot.md#ai-check). The stored
   * message loses its flag, and the `release` event lets the overlays show it. `gone`: the object no longer has it.
   */
  private async chatRelease(request: Request): Promise<Response> {
    const parsed = chatReleaseSchema.safeParse(await request.json().catch((): null => null));
    if (!parsed.success) return reply("Invalid release", 400);
    const { platform, messageId } = parsed.data;
    const changed: number = this.ctx.storage.sql.exec(
      "UPDATE events SET body=json_remove(body, '$.flag') WHERE platform=? AND message_id=? AND json_extract(body, '$.flag') IS NOT NULL",
      platform,
      messageId,
    ).rowsWritten;
    // A message that left storage (an automatic delete) still gets the event: Live takes it off its flagged list.
    this.broadcast({ kind: "release", platform, messageId, receivedAt: Date.now() });
    return Response.json({ result: changed === 0 ? "gone" : "done" });
  }

  /**
   * The AI check flagged a message: the stored message gets the flag, so a reconnect snapshot keeps it off the overlay,
   * and the `flag` event takes it off the overlays and lists it in Live. A message that left storage (deleted, or
   * older than the snapshot) gets no event.
   */
  private flagged(platform: ActivityPlatform, messageId: string, category: AiFlag): void {
    const changed: number = this.ctx.storage.sql.exec(
      "UPDATE events SET body=json_set(body, '$.flag', ?) WHERE platform=? AND message_id=?",
      category,
      platform,
      messageId,
    ).rowsWritten;
    if (changed > 0) this.broadcast({ kind: "flag", platform, messageId, category, receivedAt: Date.now() });
  }

  /** A publish of a scheduled stream (docs/schedule-publishing.md). The Worker checked the owner and the scope. */
  private async publish(request: Request): Promise<Response> {
    const parsed = publishRequestSchema.safeParse(await request.json().catch((): null => null));
    if (!parsed.success) return reply("Invalid publish", 400);
    const deps: PublishDeps = {
      env: this.env,
      streamerId: () => this.streamerId,
      connection: this.connection.bind(this),
      freshTokens: this.freshTokens.bind(this),
    };
    return Response.json(await publishRequested(deps, parsed.data));
  }

  /** An administrator deletes the person key of one viewer (docs/stream-reports.md). */
  private async sessionForget(platform: ActivityPlatform, request: Request): Promise<Response> {
    const parsed = z
      .object({ userId: z.string().min(1).max(128) })
      .safeParse(await request.json().catch((): null => null));
    if (!parsed.success) return reply("Invalid viewer", 400);
    return Response.json({ forgotten: this.sessions.forget(platform, parsed.data.userId) });
  }

  private validStream(streamerId: string | null): streamerId is string {
    return (
      streamerId !== null &&
      STREAMER_ID.test(streamerId) &&
      this.ctx.id.toString() === this.env.CHANNEL_INGEST.idFromName(streamerId).toString() &&
      (this.streamerId === undefined || this.streamerId === streamerId)
    );
  }

  // Sockets ------------------------------------------------------------------------------------------------------

  private async subscribe(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return reply("WebSocket required", 426);
    const output: SocketKey | null = socketKey(request.headers);
    // The Worker sets these only for a valid overlay key, a valid dock key, or the signed-in owner.
    if (!output && request.headers.get("X-SB-Owner") !== "1") return reply("Forbidden", 403);
    const before = this.suspensions;
    const keysBefore = this.overlayKeys;
    const suspended = await pageSuspended(this.env.DB, this.streamerId);
    // A suspension that arrived while this check waited wins over the read. No await from here to the accept.
    if (suspended || this.suspensions !== before) return reply("Stream not found", 404);
    // A key change that arrived while this check waited revoked the key this request carries.
    if (output && this.overlayKeys !== keysBefore) return reply("Forbidden", 403);
    if (this.openSockets().length >= MAX_SOCKETS) return reply("Too many connections", 429);
    const first = this.openSockets().length === 0;
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const tags = output ? ["activity", ...keyTags(output)] : ["activity", "owner"];
    const characters = new URL(request.url).searchParams.get("characters") === "1";
    this.ctx.acceptWebSocket(server, characters ? [...tags, "characters"] : tags);
    this.send(server, this.snapshot(Date.now()));
    await this.alerts.opened(server);
    if (characters) await this.playground.open(server);
    await this.listeningStarted(first, Date.now());
    this.sessions.listenersChanged(Date.now());
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Test deployment only: sample chat, or one sample support event, as live. It reads no provider or connection. */
  private async testChat(support: boolean): Promise<Response> {
    validateTestEnvironment(this.env);
    if (this.env.APP_ENV !== "test") return reply("Not found", 404);
    const now = Date.now();
    if (!(await this.alerts.ready(now))) return reply("Alerts unavailable", 503);
    this.ingest(support ? [sampleSupportAt(now)] : sampleChatAt(now), now);
    await this.scheduleAlarm(Math.min(now + SNAPSHOT_MAX_AGE_MS + 1, this.playground.wakeAt() ?? Infinity));
    await this.alerts.wake();
    return new Response(null, { status: 204 });
  }

  /** A consumer listens: YouTube polling and the subscription checks start, each no earlier than its own wait. */
  private async listeningStarted(first: boolean, now: number): Promise<void> {
    // The watchdog measures silence from here, so a page without a consumer is never reported.
    if (first) await this.ctx.storage.put("listeningSince", now);
    await this.youtube.listeningStarted(now);
    await this.instagram.start(now);
    await this.subscriptions.listeningStarted(now);
  }

  /** An admin changed the page's status. A suspended page shows nothing: every activity socket closes. */
  private async pageStatusChanged(): Promise<Response> {
    if (await pageSuspended(this.env.DB, this.streamerId)) {
      this.suspensions += 1;
      // A poll in flight is superseded: its messages are not stored for a later snapshot.
      this.bump("youtube");
      this.bump("instagram");
      this.closeSockets("Page suspended");
    }
    return new Response(null, { status: 204 });
  }

  /** The page is going away (account deletion): close every socket and delete all stored state. */
  private async closeAll(): Promise<Response> {
    this.playground.wipe();
    this.closeSockets("Page deleted");
    for (const platform of CHANNEL_PLATFORMS) this.bump(platform);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.streamerId = undefined;
    this.forgetConnections();
    this.refreshes.clear();
    this.healthAt.clear();
    this.admissions.reset();
    this.createTables();
    this.alerts.wipe();
    this.sessions.wipe();
    this.chatBot.wipe();
    return new Response(null, { status: 204 });
  }

  private bump(platform: ActivityPlatform): void {
    this.generations.set(platform, (this.generations.get(platform) ?? 0) + 1);
  }

  /** The activity sockets still open. The runtime also lists a socket that is closing (in webSocketClose). */
  private openSockets(): WebSocket[] {
    return this.ctx
      .getWebSockets("activity")
      .filter((socket: WebSocket): boolean => socket.readyState === WebSocket.OPEN);
  }

  private closeSockets(reason: string, sockets: WebSocket[] = this.openSockets()): void {
    for (const socket of sockets) {
      this.send(socket, JSON.stringify({ type: "unavailable" }));
      socket.close(1001, reason);
    }
    this.sessions.listenersChanged(Date.now());
  }

  /** A new key of one output or of the dock revokes the old one: its sockets close at once. The others stay. */
  private async overlayKeyRevoked(request: Request): Promise<Response> {
    const output: SocketKey | null = await outputInBody(request);
    if (!output) return reply("Invalid output", 400);
    this.overlayKeys += 1;
    const mine = (socket: WebSocket): boolean => keyRevokes(this.ctx.getTags(socket), output);
    this.closeSockets("Overlay key revoked", this.openSockets().filter(mine));
    return new Response(null, { status: 204 });
  }

  webSocketMessage(socket: WebSocket): void {
    // Consumers only listen; anything but the ping (answered by the runtime) closes the socket.
    socket.close(1008, "Unsupported message");
  }

  webSocketClose(socket: WebSocket): void {
    socket.close();
    this.sessions.listenersChanged(Date.now());
  }

  webSocketError(socket: WebSocket): void {
    socket.close(1011, "Activity connection failed");
    this.sessions.listenersChanged(Date.now());
  }

  private send(socket: WebSocket, message: string): void {
    try {
      socket.send(message);
    } catch {
      // The socket already closed; the runtime calls webSocketClose.
    }
  }

  private broadcast(event: ActivityEvent): void {
    // A live message that the AI check reads waits on the overlay for its answer (docs/chat-bot.md#overlay-hold).
    const { check, hold } = this.chatBot.screening(event);
    const sent: ActivityEvent = hold > 0 && event.kind === "chat" ? { ...event, hold } : event;
    const message = JSON.stringify({ type: "event", event: sent });
    for (const socket of this.openSockets()) this.send(socket, message);
    this.playground.receive(event);
    this.alerts.receive(event);
    this.sessions.receive(event, Date.now());
    this.chatBot.receive(event, check);
  }

  // Ingestion -----------------------------------------------------------------------------------------------------

  /** The snapshot a reconnecting consumer gets. Its messages are marked not live: commands in them never run again. */
  private snapshot(now: number): string {
    this.prune(now);
    const sql = this.ctx.storage.sql;
    const events: ActivityEvent[] = snapshotEvents(EVENTS.snapshot(sql), SUPPORT.snapshot(sql));
    return snapshotMessage(events, Math.max(now - SNAPSHOT_MAX_AGE_MS, EVENTS.cut(sql)));
  }

  private prune(now: number): void {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM events WHERE received_at < ?", now - SNAPSHOT_MAX_AGE_MS);
    EVENTS.trim(sql, SNAPSHOT_SIZE);
    SUPPORT.prune(sql, now - SNAPSHOT_MAX_AGE_MS, SUPPORT_SNAPSHOT_SIZE);
    for (const table of ["seen", "deleted"] as const) {
      let count = (this.counts.get(table) ?? 0) - this.deleteIds(ID_SQL[table].expire, now - SEEN_TTL_MS);
      if (count > SEEN_MAX) count -= this.deleteIds(ID_SQL[table].trim, count - SEEN_MAX);
      this.counts.set(table, count);
    }
  }

  /** Runs a DELETE … RETURNING on an id table and returns how many rows it removed. */
  private deleteIds(query: string, value: number): number {
    return this.ctx.storage.sql.exec(query, value).toArray().length;
  }

  private known(table: IdTable, key: string): boolean {
    return this.ctx.storage.sql.exec(ID_SQL[table].find, key).toArray().length > 0;
  }

  private remember(table: IdTable, key: string, now: number): void {
    if (this.known(table, key)) return;
    this.ctx.storage.sql.exec(ID_SQL[table].add, key, now);
    this.counts.set(table, (this.counts.get(table) ?? 0) + 1);
  }

  /** Marks a key as seen. Returns false when it was seen before (a duplicate delivery). */
  private firstSight(key: string, now: number): boolean {
    if (this.known("seen", key)) return false;
    this.remember("seen", key, now);
    return true;
  }

  /** A verified delivery from the Worker: `{deliveryId, events}`. */
  private async receive(platform: ActivityPlatform, request: Request): Promise<Response> {
    const body: unknown = await request.json().catch((): null => null);
    const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    const { deliveryId, channelId } = record;
    // At most MAX_DELIVERY_EVENTS events of any kind, so moderation in one delivery is bounded too.
    const events = Array.isArray(record.events) ? record.events.slice(0, MAX_DELIVERY_EVENTS) : null;
    if (typeof deliveryId !== "string" || deliveryId.length > 128 || typeof channelId !== "string" || events === null)
      return reply("Invalid event", 400);
    // Deduplication and admission come first: neither reads D1, so a burst costs no database reads.
    const now = Date.now();
    this.prune(now);
    if (this.known("seen", `delivery:${platform}:${deliveryId}`)) return new Response(null, { status: 204 });
    const parsed: IngestEvent[] = [];
    for (const event of events) {
      const { success, data } = activityEventSchema.safeParse(event);
      if (success && data.platform === platform) parsed.push(data);
    }
    const all = this.admitEvents(parsed, now);
    if (all.length === 0) return new Response(null, { status: 204 });
    const ready = await this.alerts.ready(earliestAt(feedEvents(all), now));
    if (!ready) return reply("Alerts unavailable", 503); // Before the checks.
    // The live stream of the schedule, read before the checks: no await comes between them and the ingest.
    await this.sessions.ready(now);
    const connection = await this.connection(platform);
    // A delivery for a channel that is gone, needs a new authorization, belongs to a suspended page, or comes from
    // another channel (a route cached before the page changed its channel) is dropped.
    if (
      !connection ||
      connection.status === "needs_reauth" ||
      connection.suspended ||
      connection.externalId !== channelId
    )
      return new Response(null, { status: 204 });
    // Support events count only while the connection reads them. The chat of the same delivery goes on.
    const admitted = connection.support ? all : withoutSupport(all);
    if (admitted.length === 0) return new Response(null, { status: 204 });
    // A parallel copy of this delivery can finish while the connection is read.
    if (this.known("seen", `delivery:${platform}:${deliveryId}`)) return new Response(null, { status: 204 });
    // Every accepted delivery is remembered: a repeated clear or ban would otherwise remove newer chat again.
    this.remember("seen", `delivery:${platform}:${deliveryId}`, now);
    this.ingest(admitted, now);
    await this.sessions.flush();
    await this.sessions.wake(Date.now());
    // The alarm expires stored messages and ids on time, also when no further delivery comes.
    await this.scheduleAlarm(Math.min(now + SNAPSHOT_MAX_AGE_MS + 1, this.playground.wakeAt() ?? Infinity));
    await this.alerts.wake();
    await this.accepted(platform, connection, now);
    return new Response(null, { status: 204 });
  }

  /**
   * A direct tip from the tip route of the Worker (docs/tip-services.md). The routes of the owner and of the dock
   * never send it, and the schema takes only a live tip event. The tip goes through `ingest` as the support event
   * of a platform does: the same dedupe, support table, snapshot, sockets, alerts, and goal. It takes no token of
   * the admission bucket: the service signed it, and the Worker limits each URL. An event ID that the object knows
   * is a success, so the Worker sets `delivered_at`. A suspended page takes in no tip event.
   */
  private async tip(request: Request): Promise<Response> {
    const parsed = tipEventSchema.safeParse(await request.json().catch((): null => null));
    if (!parsed.success) return reply("Invalid tip", 400);
    const now = Date.now();
    this.prune(now);
    if (this.known("seen", `support:${parsed.data.id}`)) return new Response(null, { status: 204 });
    if (await pageSuspended(this.env.DB, this.streamerId)) return new Response(null, { status: 204 });
    if (!(await this.alerts.ready(earliestAt([parsed.data], now)))) return reply("Alerts unavailable", 503);
    this.ingest([parsed.data], now);
    // The alarm expires the stored event on time, also when no other event comes.
    await this.scheduleAlarm(Math.min(now + SNAPSHOT_MAX_AGE_MS + 1, this.playground.wakeAt() ?? Infinity));
    await this.alerts.wake();
    return new Response(null, { status: 204 });
  }

  /** An accepted delivery proves that the channel works: it records the time and ends an `error` status. */
  private async accepted(platform: ActivityPlatform, connection: Connection, now: number): Promise<void> {
    await this.touch(platform, connection, now);
    if (connection.status !== "error") return;
    // A revocation can arrive during the write above: the status it set stands.
    const current = await this.connection(platform);
    if (current?.id === connection.id && current.status === "error")
      await this.setStatus(platform, current, "active", null);
  }

  /** The admitted feed events (`admitFeed`), then the live signals: a signal takes no token of a bucket. */
  private admitEvents(events: readonly IngestEvent[], now: number): IngestEvent[] {
    return [...this.admitFeed(feedEvents(events), now), ...events.filter(isStreamSignal)];
  }

  /**
   * The feed events to ingest, in their order: the newest new chat messages the chat bucket allows, and the
   * moderation and support events their buckets allow. The buckets are separate, so a flood of chat or of follows
   * cannot keep a deleted message on screen. Chat already seen or deleted costs no token, and neither does a support
   * event already seen. Status events come only from the object itself.
   */
  private admitFeed(events: readonly ActivityEvent[], now: number): ActivityEvent[] {
    const fresh = events.filter((event: ActivityEvent): boolean => {
      if (event.kind === "status") return false;
      if (event.kind === "chat") return !this.known("deleted", event.id) && !this.known("seen", `message:${event.id}`);
      // Kick copies of one ban can reach other apps and come back with new delivery ids: a ban is deduplicated by
      // its content.
      if (event.kind === "ban") return !this.known("seen", banKey(event));
      // A provider retry and a YouTube page that comes again have the same event id.
      return !isSupport(event) || !this.known("seen", `support:${event.id}`);
    });
    const chats = fresh.filter((event: ActivityEvent) => event.kind === "chat").length;
    const support = fresh.filter(isSupport).length;
    let skipChat = chats - this.admissions.admit("chat", chats, now);
    let keepSupport = this.admissions.admit("support", support, now);
    let keepModeration = this.admissions.admit("moderation", fresh.length - chats - support, now);
    const kept = fresh.filter((event: ActivityEvent): boolean => {
      if (event.kind === "chat") return skipChat-- <= 0;
      return isSupport(event) ? keepSupport-- > 0 : keepModeration-- > 0;
    });
    // The recorder marks the counts of a platform with dropped events as low.
    const lost = fresh.filter((event: ActivityEvent): boolean => !kept.includes(event));
    if (lost.length > 0) this.sessions.dropped(lost, now);
    return kept;
  }

  /**
   * Stores and broadcasts events that already passed admission. The live signals come out first: only the session
   * recorder gets them. No socket, snapshot, support table, alert or goal gets one (docs/stream-reports.md).
   */
  private ingest(events: readonly IngestEvent[], now: number): void {
    for (const event of events) if (isStreamSignal(event)) this.sessions.signal(event, now);
    const feed: ActivityEvent[] = feedEvents(events);
    for (const event of feed) if (this.store(event, now)) this.broadcast(eventForBroadcast(event, now));
    this.prune(now);
  }

  /** Stores what an event changes. False for an event that came before: it is neither stored nor sent. */
  private store(event: ActivityEvent, now: number): boolean {
    const sql = this.ctx.storage.sql;
    if (event.kind === "chat") {
      // A message that was deleted (even before it arrived) or delivered before never enters again.
      if (this.known("deleted", event.id) || !this.firstSight(`message:${event.id}`, now)) return false;
      sql.exec(
        "INSERT INTO events (platform, message_id, user_id, received_at, body) VALUES (?, ?, ?, ?, ?)",
        event.platform,
        event.messageId,
        event.user.id,
        event.receivedAt,
        JSON.stringify(event),
      );
    } else if (isSupport(event)) {
      // Each support event counts one time: a second one with the same id never enters.
      if (!this.firstSight(`support:${event.id}`, now)) return false;
      SUPPORT.add(sql, event);
    } else if (event.kind === "delete") {
      // A YouTube page that comes again has the same removals. The sockets hid the message at the first one, and
      // the recorder counts a removed message one time.
      const key = `${event.platform}:${event.messageId}`;
      if (this.known("deleted", key)) return false;
      this.remember("deleted", key, now);
      sql.exec("DELETE FROM events WHERE platform=? AND message_id=?", event.platform, event.messageId);
    } else if (event.kind === "ban" || event.kind === "clear_user") {
      if (event.kind === "ban") this.remember("seen", banKey(event), now);
      sql.exec("DELETE FROM events WHERE platform=? AND user_id=?", event.platform, event.userId);
    } else if (event.kind === "clear") {
      sql.exec("DELETE FROM events WHERE platform=?", event.platform);
    }
    return true;
  }

  // Connections ---------------------------------------------------------------------------------------------------

  private forgetConnections(): void {
    this.subscriptions.forget();
    this.connections.clear();
    this.connectionEpoch += 1;
    // A connect writes new scopes, and a disconnect removes them: the chatbot reads them again.
    this.chatBot.configChanged();
  }

  /**
   * The connection of a platform, cached for CONNECTION_CACHE_MS. A read that a cache clear (a connect, disconnect,
   * status or page change) overtook is read again; after CONNECTION_READS such reads the answer is no connection.
   */
  private async connection(platform: ActivityPlatform): Promise<Connection | null> {
    const now = Date.now();
    const cached = this.connections.get(platform);
    if (cached && now - cached.at < CONNECTION_CACHE_MS) return cached.value;
    for (let read = 0; read < CONNECTION_READS; read++) {
      const epoch = this.connectionEpoch;
      const value = await readConnection(this.env.DB, this.streamerId, platform);
      if (epoch !== this.connectionEpoch) continue;
      this.connections.set(platform, { value, at: now });
      return value;
    }
    return null;
  }

  private async setStatus(
    platform: ActivityPlatform,
    connection: Connection,
    status: ChannelStatus,
    code: ChannelStatusCode | null,
  ): Promise<void> {
    // A row that a disconnect marked keeps its mark, so the disconnect's final delete still matches it. The time
    // tells the controls when the status began (for example the quota day) and starts the 7-day removal of a
    // connection that needs a new authorization.
    const epoch = this.connectionEpoch;
    const result = await this.env.DB.prepare(
      `UPDATE channel_connections SET status=?1, status_code=?2,
          updated_at = CASE WHEN status IS NOT ?1 OR status_code IS NOT ?2 THEN ?3 ELSE updated_at END
        WHERE id=?4 AND (status_code IS NULL OR status_code <> 'disconnecting')`,
    )
      .bind(status, code, Date.now(), connection.id)
      .run();
    // A read that started before this write must not cache the old status. When a cache clear ran during the
    // write, or the write changed no row (a disconnect marked it), the next use reads the row again.
    const overtaken = this.connectionEpoch !== epoch || result.meta.changes === 0;
    this.connectionEpoch += 1;
    const cached = this.connections.get(platform);
    if (overtaken) this.connections.delete(platform);
    else if (cached?.value?.id === connection.id) cached.value = { ...cached.value, status, code };
    // Only the platform and fixed codes: never an id, a name or provider text.
    if (status !== connection.status || status !== "active")
      console.warn("channel_status_changed", { platform, status, code });
    this.broadcast({ kind: "status", platform, status, ...(code ? { code } : {}) });
  }

  private async touch(platform: ActivityPlatform, connection: Connection, now: number): Promise<void> {
    if (now - (this.healthAt.get(platform) ?? 0) < HEALTH_INTERVAL_MS) return;
    this.healthAt.set(platform, now);
    await this.env.DB.prepare("UPDATE channel_connections SET last_event_at=? WHERE id=?")
      .bind(now, connection.id)
      .run();
  }

  /**
   * The connection's tokens with a usable access token, refreshed first when it is about to expire. A second
   * caller during a refresh gets the same result, so one refresh token is never used twice.
   */
  private freshTokens(platform: ActivityPlatform, connection: Connection): Promise<StoredTokens> {
    const pending = this.refreshes.get(connection.id);
    if (pending) return pending;
    const refresh = this.loadFreshTokens(platform, connection).finally((): void => {
      this.refreshes.delete(connection.id);
    });
    this.refreshes.set(connection.id, refresh);
    return refresh;
  }

  /**
   * Stored tokens. A row that does not decrypt (a removed key, a damaged value) needs a new authorization. Any other
   * failure (a D1 fault) passes through: it must never mark a working authorization as revoked.
   */
  private async storedTokens(platform: ActivityPlatform, connection: Connection): Promise<StoredTokens | null> {
    try {
      return await loadTokens(this.env, connection.id, platform);
    } catch (error: unknown) {
      if (error instanceof TokensUnreadable) throw new ReauthRequired();
      throw error;
    }
  }

  private async loadFreshTokens(platform: ActivityPlatform, connection: Connection): Promise<StoredTokens> {
    const tokens = await this.storedTokens(platform, connection);
    if (!tokens) throw new ReauthRequired();
    const now = Date.now();
    if (tokens.expiresAt === null || tokens.expiresAt - REFRESH_MARGIN_MS > now) return tokens;
    if (!tokens.refreshToken) throw new ReauthRequired();
    let refreshed: Awaited<ReturnType<typeof refreshTokens>>;
    try {
      refreshed = await refreshTokens(this.env, platform, tokens.refreshToken, now);
    } catch (error: unknown) {
      // A reconnect may have stored a new authorization while the old one was refused: use the new one.
      if (!(error instanceof ReauthRequired)) throw error;
      const current = await this.storedTokens(platform, connection);
      if (!current || current.updatedAt === tokens.updatedAt) throw error;
      return current;
    }
    if (!(await replaceTokens(this.env, connection.id, platform, refreshed, tokens.updatedAt, now))) {
      // Another writer (a reconnect) stored newer tokens: use those.
      const current = await this.storedTokens(platform, connection);
      if (!current) throw new ReauthRequired();
      return current;
    }
    return { ...refreshed, keyId: tokens.keyId, updatedAt: Math.max(now, tokens.updatedAt + 1) };
  }

  /** After a (re)connect: creates the provider subscriptions and starts YouTube polling. */
  private async connectChannel(
    platform: ActivityPlatform,
  ): Promise<{ status: ChannelStatus; code: ChannelStatusCode | null }> {
    const connection = await this.connection(platform);
    if (!connection) return { status: "error", code: "subscribe_failed" };
    // A connect is a new authorization: polls that started under the old one are superseded and write nothing.
    // A close (account deletion) that overtakes this connect deleted all storage: nothing is written back.
    this.bump(platform);
    const generation = this.generations.get(platform);
    const overtaken = (): boolean => this.generations.get(platform) !== generation;
    try {
      const tokens = await this.freshTokens(platform, connection);
      await this.subscriptions.resubscribe(platform, connection, tokens.accessToken, overtaken);
      if (overtaken()) return { status: "error", code: "subscribe_failed" };
      await this.connectionStarted(platform, Date.now());
      await this.setStatus(platform, connection, "active", null);
      return { status: "active", code: null };
    } catch (error: unknown) {
      const reauth = error instanceof ReauthRequired;
      const code: ChannelStatusCode = reauth ? "authorization_revoked" : "subscribe_failed";
      const status: ChannelStatus = reauth ? "needs_reauth" : "error";
      if (!reauth)
        console.error("channel_connect_failed", { platform, cause: error instanceof Error ? error.name : "unknown" });
      // A newer connect or a close overtook this one: its outcome stands, so this failure writes nothing.
      if (overtaken()) return { status: "error", code };
      await this.setStatus(platform, connection, status, code);
      return { status, code };
    }
  }

  /** A connect succeeded: YouTube polling starts, and the next subscription check waits one interval. */
  private async connectionStarted(platform: ActivityPlatform, now: number): Promise<void> {
    if (platform === "instagram") return this.instagram.start(now);
    if (platform !== "youtube") return this.subscriptions.connected(platform, now);
    await this.youtube.connected(now);
  }

  /**
   * Before the API deletes the connection: deletes the provider subscriptions, revokes the authorization (best
   * effort), purges the channel's messages and stops polling. Returns whether the provider confirmed the revoke.
   */
  private async disconnectChannel(platform: ActivityPlatform): Promise<{ revoked: boolean; unsubscribed: boolean }> {
    this.bump(platform);
    const generation = this.generations.get(platform);
    return this.subscriptions.serial(platform, () => this.cleanupChannel(platform, generation));
  }

  private async cleanupChannel(
    platform: ActivityPlatform,
    generation: number | undefined,
  ): Promise<{ revoked: boolean; unsubscribed: boolean }> {
    if (this.generations.get(platform) !== generation) return { revoked: false, unsubscribed: false };
    const connection = await this.connection(platform);
    const key = `subs:${platform}`;
    let revoked = false;
    let unsubscribed = true;
    let left: string[] = [];
    if (connection) {
      let tokens: StoredTokens | null;
      try {
        tokens = await this.freshTokens(platform, connection);
      } catch {
        // An expired token that cannot refresh may still revoke the refresh token.
        tokens = await loadTokens(this.env, connection.id, platform).catch((): null => null);
      }
      const known = await this.subscriptions.known(platform, connection, tokens?.accessToken ?? null);
      left = await unsubscribe(this.env, platform, known.ids, tokens?.accessToken ?? null);
      // Reported as done only when the provider's own list was read and every delete succeeded.
      unsubscribed = known.listed && left.length === 0;
      // A grant that another page's connection uses stays: this connection's tokens go with its row.
      if (tokens)
        revoked = (await grantShared(this.env.DB, connection.id)) || (await revokeToken(this.env, platform, tokens));
    }
    // A close (account deletion) during this disconnect already deleted all storage: write nothing back.
    if (this.generations.get(platform) !== generation) return { revoked, unsubscribed };
    // Ids that could not be deleted stay stored: a later connect deletes them first.
    if (left.length > 0) await this.ctx.storage.put(key, left);
    else await this.ctx.storage.delete(key);
    if (platform === "youtube" || platform === "instagram") await this.ctx.storage.delete(platform);
    // The emoji pictures belong to the channel: a channel connected later must not show them.
    if (platform === "youtube") await this.ctx.storage.delete("youtubeEmojis");
    await this.ctx.storage.delete(`repair:${platform}`);
    EVENTS.dropPlatform(this.ctx.storage.sql, platform);
    SUPPORT.dropPlatform(this.ctx.storage.sql, platform);
    this.alerts.dropPlatform(platform);
    this.sessions.dropPlatform(platform);
    this.broadcast({ kind: "status", platform, status: "disconnected" });
    return { revoked, unsubscribed };
  }

  /** The Worker saw a Twitch `revocation`. A revoked authorization waits for the owner; any other gets a repair. */
  private async statusChanged(platform: ActivityPlatform, request: Request): Promise<Response> {
    const parsed = z
      .object({ code: z.enum(CHANNEL_STATUS_CODES) })
      .safeParse(await request.json().catch((): null => null));
    if (!parsed.success) return reply("Invalid status", 400);
    const { code } = parsed.data;
    const connection = await this.connection(platform);
    if (!connection) return new Response(null, { status: 204 });
    const reauth = code === "authorization_revoked";
    await this.setStatus(platform, connection, reauth ? "needs_reauth" : "error", code);
    if (!reauth) await this.subscriptions.owe(platform, Date.now());
    return new Response(null, { status: 204 });
  }

  // Alarm ---------------------------------------------------------------------------------------------------------

  /** Sets the alarm to `at`, unless it already runs earlier. */
  private async scheduleAlarm(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Expires old snapshot messages, so nothing stays past SNAPSHOT_MAX_AGE_MS even when no more traffic comes, and
   * polls YouTube. Polling runs only while a consumer listens, so an idle page spends no quota.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    if (channelsOff(this.env)) this.closeSockets("Channels off");
    this.prune(now);
    const expiry = nextExpiry(this.ctx.storage.sql);
    const cleanup = expiry === null ? null : Math.max(expiry, now + CLEANUP_INTERVAL_MS);
    // The cleanup alarm and the alerts come before the poll: a failed or slow poll holds neither of them.
    if (cleanup !== null) await this.ctx.storage.setAlarm(cleanup);
    // Each host runs on its own: one that fails does not hold the others, and the alarm comes back for it soon. A
    // thrown alarm would run each host again, the poll too.
    const failed: string[] = [];
    const step = async (name: string, run: () => Promise<unknown>): Promise<void> => {
      try {
        await run();
      } catch (error: unknown) {
        failed.push(name);
        console.error("channel_alarm_step_failed", {
          step: name,
          cause: error instanceof Error ? error.name : "unknown",
        });
      }
    };
    await step("alerts", () => this.alerts.alarm());
    // Each poller reads its own platform and state, and a failed poll comes back after the cleanup interval: they
    // run side by side, so a slow YouTube poll does not hold the Instagram one.
    const poll = async (
      platform: ActivityPlatform,
      poller: YoutubePoller | InstagramPoller,
    ): Promise<number | null> => {
      try {
        return await poller.poll(now);
      } catch (error: unknown) {
        console.error("channel_poll_failed", { platform, cause: error instanceof Error ? error.name : "unknown" });
        return CLEANUP_INTERVAL_MS;
      }
    };
    const polled: (number | null)[] = await Promise.all([
      poll("youtube", this.youtube),
      poll("instagram", this.instagram),
    ]);
    let wait: number | null = null;
    for (const next of polled) if (next !== null) wait = Math.min(wait ?? Infinity, next);
    await step("subscriptions", async (): Promise<void> => {
      const repair = await this.subscriptions.due(now);
      if (repair !== null) wait = Math.min(wait ?? Infinity, repair);
    });
    if (wait !== null) await this.ctx.storage.setAlarm(cleanup === null ? now + wait : Math.min(cleanup, now + wait));
    // The playground restarts after an eviction and sets its watchdog, or saves a pending checkpoint.
    await step("playground", () => this.playground.alarm());
    await step("alerts_wake", () => this.alerts.wake());
    // The timers of the chatbot set the alarm only earlier, as the sessions do.
    await step("chat_bot", () => this.chatBot.alarm());
    // Last: it sets the alarm only earlier, so the waits above stand.
    await step("sessions", () => this.sessions.alarm(Date.now()));
    if (failed.length > 0) await this.scheduleAlarm(Date.now() + CLEANUP_INTERVAL_MS);
  }
}
