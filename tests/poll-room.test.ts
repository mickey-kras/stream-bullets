import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../app/env";
import { MASH_FLUSH_MS, MASH_TICK_MS } from "../app/lib/mash";
import { DEFAULT_LAYERS, emptyCells, type Orientation } from "../app/lib/overlay-layers";
import { MAX_PENDING_MESSAGES } from "../app/server/message-gate";
import { SIDE_RECHECK_MS } from "../app/server/mash-sql";
import { IDLE_RESYNC_MS, PollRoom, RESYNC_INTERVAL_MS } from "../app/server/poll-room";
import type { LiveSnapshot } from "../app/types";
import { createTestDatabase, type TestDatabase } from "./helpers/database";
import {
  faultyDatabase,
  FakeSocket,
  installWorkersRuntime,
  LIVE_SCHEMA,
  liveRows,
  RoomNamespace,
  serverSocketOf,
} from "./helpers/room";

vi.mock("cloudflare:workers", () => import("./helpers/room"));

// Use manual alarms and a fake 5 Hz clock. realtime.test.ts runs the same room in workerd.

const origin = "https://streambullets.test";
const KEY = "a".repeat(64);
const MINUTE = 60_000;

type Reply = { type: string; id?: string; mine?: number; accepted?: number; reason?: string };
type Tick = {
  type: "mash";
  id: string;
  phase: string;
  totals: number[];
  players: number;
  assisted: number;
  tps: number;
};

let database: TestDatabase;
let faults: ReturnType<typeof faultyDatabase>;
let rooms: RoomNamespace<PollRoom>;
let streamerId: string;
const rows = liveRows(
  () => database.db,
  () => streamerId,
);

function seat(index: number): string {
  return index.toString(16).padStart(64, "0");
}

function room(): PollRoom {
  return rooms.entry(streamerId).room;
}

function state(): ReturnType<RoomNamespace<PollRoom>["entry"]>["state"] {
  return rooms.entry(streamerId).state;
}

function call(path: string, init: RequestInit = {}, id: string = streamerId): Promise<Response> {
  return rooms
    .get(rooms.idFromName(streamerId))
    .fetch(`https://poll-room.internal/${path}?streamerId=${encodeURIComponent(id)}`, init);
}

function post(path: string, body?: unknown): Promise<Response> {
  return call(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
}

interface Visitor {
  key?: string;
  user?: string;
  owner?: boolean;
  /** An OBS source with the key of an output. `true` is the horizontal output. */
  overlay?: boolean | Orientation;
  /** The OBS dock with the dock key. */
  dock?: boolean;
}

function subscribe(visitor: Visitor = {}): Promise<Response> {
  const headers: Record<string, string> = { Upgrade: "websocket", "X-Stream-Bullets-Client": visitor.key ?? KEY };
  if (visitor.user) headers["X-SB-User"] = visitor.user;
  if (visitor.owner) headers["X-SB-Owner"] = "1";
  if (visitor.overlay) headers["X-SB-Overlay"] = visitor.overlay === true ? "horizontal" : visitor.overlay;
  if (visitor.dock) headers["X-SB-Dock"] = "1";
  return call("subscribe", { headers });
}

async function join(visitor: Visitor = {}): Promise<FakeSocket> {
  const response = await subscribe(visitor);
  expect(response.status).toBe(101);
  return serverSocketOf((response as Response & { webSocket: unknown }).webSocket);
}

// Join 1 ms apart to fix admission order.
async function joinAll(count: number, visitor: (index: number) => Visitor): Promise<FakeSocket[]> {
  const joined: FakeSocket[] = [];
  for (let index = 0; index < count; index += 1) {
    joined.push(await join(visitor(index)));
    vi.setSystemTime(Date.now() + 1);
  }
  return joined;
}

async function tap(
  socket: FakeSocket,
  id: string,
  n: number,
  seq: number,
  assisted = false,
): Promise<Reply | undefined> {
  const before = socket.sent.length;
  await room().webSocketMessage(socket as unknown as WebSocket, JSON.stringify({ t: "tap", id, n, assisted, seq }));
  return socket
    .messages<Reply>()
    .slice(before)
    .find((message: Reply): boolean => message.type === "mash-ack" || message.type === "mash-denied");
}

// Fire and consume the alarm as the runtime does.
async function fireAlarm(): Promise<void> {
  state().storage.alarm = null;
  await room().alarm();
}

async function alarmAfter(ms: number): Promise<void> {
  vi.setSystemTime(Date.now() + ms);
  await fireAlarm();
}

function lastOf<T>(socket: FakeSocket, type: string): T | undefined {
  return socket.ofType<T>(type).at(-1);
}

function deferredDatabaseOperation(
  real: D1Database,
  operation: "batch" | "side",
): {
  db: D1Database;
  started: Promise<void>;
  completed: Promise<void>;
  release: () => void;
} {
  let release = (): void => undefined;
  let entered = (): void => undefined;
  let finished = (): void => undefined;
  const completed = new Promise<void>((resolve): void => {
    finished = resolve;
  });
  const blocked = new Promise<void>((resolve): void => {
    release = resolve;
  });
  const started = new Promise<void>((resolve): void => {
    entered = resolve;
  });
  const wait = async (): Promise<void> => {
    entered();
    await blocked;
  };
  const wrapSide = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target: D1PreparedStatement, key: string | symbol): unknown {
        if (key === "bind") return (...values: unknown[]): D1PreparedStatement => wrapSide(target.bind(...values));
        if (key === "first")
          return async <T>(column?: string): Promise<T | null> => {
            await wait();
            const result: T | null = await (column === undefined ? target.first<T>() : target.first<T>(column));
            finished();
            return result;
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  const db = new Proxy(real, {
    get(target: D1Database, key: string | symbol): unknown {
      if (key === "prepare")
        return (sql: string): D1PreparedStatement => {
          const statement: D1PreparedStatement = target.prepare(sql);
          return operation === "side" && sql.startsWith("SELECT choice FROM entry_votes")
            ? wrapSide(statement)
            : statement;
        };
      if (key === "batch")
        return async <T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
          if (operation === "batch") await wait();
          const result: D1Result<T>[] = await target.batch<T>(statements);
          if (operation === "batch") finished();
          return result;
        };
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { db, started, completed, release };
}

beforeAll(async (): Promise<void> => {
  installWorkersRuntime();
  database = await createTestDatabase({ migrate: false });
  await database.db.exec(LIVE_SCHEMA.trim());
});

beforeEach(async (): Promise<void> => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  streamerId = crypto.randomUUID();
  await database.db.prepare("INSERT INTO streamers (id) VALUES (?)").bind(streamerId).run();
  faults = faultyDatabase(database.db);
  const env = { DB: faults.db, APP_ORIGIN: origin } as AppEnv;
  rooms = new RoomNamespace((roomState) => new PollRoom(roomState as unknown as DurableObjectState, env));
  env.POLL_ROOMS = rooms as unknown as DurableObjectNamespace;
});

afterEach((): void => {
  vi.useRealTimers();
});

afterAll(async (): Promise<void> => {
  vi.unstubAllGlobals();
  await database?.dispose();
});

describe("live room requests", (): void => {
  it("refuses a request for another page, an unknown path, the wrong method and bad identities", async (): Promise<void> => {
    expect((await call("subscribe", {}, crypto.randomUUID())).status).toBe(400);
    expect((await call("subscribe", {}, "not-a-uuid")).status).toBe(400);
    expect((await call("missing")).status).toBe(404);
    expect((await call("subscribe", { method: "POST" })).status).toBe(405);
    expect((await call("refresh")).status).toBe(405);
    expect((await call("subscribe")).status).toBe(426);
    const foreign = await call("subscribe", {
      headers: { Upgrade: "websocket", Origin: "https://foreign.test", "X-Stream-Bullets-Client": KEY },
    });
    expect(foreign.status).toBe(403);
    expect((await subscribe({ key: "not-a-digest" })).status).toBe(400);
    expect((await subscribe({ user: "bad user!" })).status).toBe(400);
    expect(await (await subscribe({ user: "bad user!" })).json()).toEqual({ error: "Invalid account" });
    expect(state().accepted).toHaveLength(0);
  });

  it("allows isolated internal test reset only in a configured test environment", async (): Promise<void> => {
    expect((await post("test-reset")).status).toBe(404);
    const testEnv = {
      DB: faults.db,
      APP_ENV: "test",
      APP_ORIGIN: "https://test.streambullets.com",
      TEST_ACCESS_SECRET: "test-only-access-secret-with-at-least-32-bytes",
      BETTER_AUTH_SECRET: "test-authentication-secret-with-at-least-32-bytes",
      TEST_DATABASE_ID: "e475eb5b-db31-43bd-8692-5926711e8faa",
      ADMIN_EMAILS: "admin@example.test",
    } as AppEnv;
    rooms = new RoomNamespace((roomState) => new PollRoom(roomState as unknown as DurableObjectState, testEnv));
    testEnv.POLL_ROOMS = rooms as unknown as DurableObjectNamespace;
    expect((await call("test-reset")).status).toBe(405);
    const socket = await join();
    state().storage.sql.exec("INSERT INTO tap_journal VALUES (?, NULL, ?, 0, 2, 0)", crypto.randomUUID(), "viewer");
    await state().storage.setAlarm(Date.now() + 1000);
    expect((await post("test-reset")).status).toBe(204);
    expect(socket.open).toBe(false);
    expect(state().storage.sql.exec("SELECT * FROM tap_journal").toArray()).toEqual([]);
    expect(await state().storage.getAlarm()).toBeNull();
    expect((await subscribe()).status).toBe(101);
  });

  it("closes a subscription accepted while a test reset drains its delayed snapshot", async (): Promise<void> => {
    let release = (): void => undefined;
    let entered = (): void => undefined;
    const blocked = new Promise<void>((resolve): void => {
      release = resolve;
    });
    const started = new Promise<void>((resolve): void => {
      entered = resolve;
    });
    const delayed = new Proxy(database.db, {
      get(target: D1Database, key: string | symbol): unknown {
        if (key === "batch")
          return async <T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
            entered();
            await blocked;
            return target.batch<T>(statements);
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    const testEnv = {
      DB: delayed,
      APP_ENV: "test",
      APP_ORIGIN: "https://test.streambullets.com",
      TEST_ACCESS_SECRET: "test-only-access-secret-with-at-least-32-bytes",
      BETTER_AUTH_SECRET: "test-authentication-secret-with-at-least-32-bytes",
      TEST_DATABASE_ID: "e475eb5b-db31-43bd-8692-5926711e8faa",
      ADMIN_EMAILS: "admin@example.test",
    } as AppEnv;
    rooms = new RoomNamespace((roomState) => new PollRoom(roomState as unknown as DurableObjectState, testEnv));
    testEnv.POLL_ROOMS = rooms as unknown as DurableObjectNamespace;
    const subscription = subscribe();
    await started;
    const reset = post("test-reset");
    await Promise.resolve();
    await Promise.resolve();
    expect(state().accepted).toHaveLength(0);
    release();
    const response = await subscription;
    expect(response.status).toBe(101);
    const socket = serverSocketOf((response as Response & { webSocket: unknown }).webSocket);
    expect((await reset).status).toBe(204);
    expect(socket.open).toBe(false);
    expect(await state().storage.getAlarm()).toBeNull();
  });

  it("admits a socket from the app's own origin", async (): Promise<void> => {
    const response = await call("subscribe", {
      headers: { Upgrade: "websocket", Origin: origin, "X-Stream-Bullets-Client": KEY },
    });
    expect(response.status).toBe(101);
  });

  it("stays bound to the first page it served", async (): Promise<void> => {
    const other = crypto.randomUUID();
    rooms = new RoomNamespace((roomState) => {
      roomState.storage.values.set("streamerId", other);
      return new PollRoom(
        roomState as unknown as DurableObjectState,
        { DB: faults.db, POLL_ROOMS: rooms } as unknown as AppEnv,
      );
    });
    expect((await subscribe()).status).toBe(400);
  });

  it("binds itself to its page on the first request and remembers it", async (): Promise<void> => {
    await join();
    expect(await state().storage.get("streamerId")).toBe(streamerId);
  });

  it("answers pings without waking the room", async (): Promise<void> => {
    await join();
    expect(state().autoResponse).toMatchObject({ request: "ping", response: "pong" });
  });
});

describe("live room admission", (): void => {
  it("holds each client to ten sockets and frees a seat when one closes", async (): Promise<void> => {
    const sockets = await joinAll(10, () => ({ key: KEY }));
    const refused = await subscribe({ key: KEY });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "Too many live connections from this client" });
    await join({ key: "b".repeat(64) });
    sockets[0].close(1000, "Gone");
    await join({ key: KEY });
  });

  it("re-checks the cap after loading the snapshot, so overlapping subscriptions never pass it", async (): Promise<void> => {
    const responses = await Promise.all(Array.from({ length: 12 }, () => subscribe({ key: KEY })));
    expect(responses.map((response) => response.status).sort()).toEqual([...Array<number>(10).fill(101), 429, 429]);
  });

  it("lets signed-out sockets fill half the room, then only signed-in viewers", async (): Promise<void> => {
    await joinAll(100, (index) => ({ key: seat(index) }));
    const refused = await subscribe({ key: seat(500) });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: "Stream is full" });
    await join({ key: seat(501), user: "member-1" });
  });

  it("gives a signed-in viewer the seat of the oldest signed-out socket in a full room", async (): Promise<void> => {
    const anonymous = await joinAll(100, (index) => ({ key: seat(index) }));
    await joinAll(100, (index) => ({ key: seat(200 + index), user: `member-${index}` }));
    await join({ key: seat(400), user: "late-member" });
    expect(anonymous[0].ofType("unavailable")).toHaveLength(1);
    expect([anonymous[0].closeCode, anonymous[0].closeReason]).toEqual([1013, "Live room is full"]);
    expect(anonymous.slice(1).every((socket) => socket.open)).toBe(true);
    expect((await subscribe({ key: seat(401) })).status).toBe(503);
  });

  it("refuses a signed-in viewer when the room is full of signed-in viewers", async (): Promise<void> => {
    await joinAll(200, (index) => ({ key: seat(index), user: `member-${index}` }));
    expect((await subscribe({ key: seat(300), user: "late-member" })).status).toBe(503);
  });

  it("always admits the page owner: past the client cap, and in a full room by evicting the oldest", async (): Promise<void> => {
    await joinAll(10, () => ({ key: KEY }));
    const owner = await join({ key: KEY, user: "owner-1", owner: true });
    expect(state().tagsOf(owner)).toEqual(["role:owner"]);
    const members = await joinAll(189, (index) => ({ key: seat(index), user: `member-${index}` }));
    // Full room: 10 guests, one owner, 189 members. A new owner socket evicts a guest.
    const anonymous = state().getWebSockets("role:anonymous");
    await join({ key: KEY, user: "owner-1", owner: true });
    expect(anonymous[0].closeCode).toBe(1013);
    for (const socket of anonymous.slice(1)) socket.close(1000, "Gone");
    await joinAll(9, (index) => ({ key: seat(300 + index), user: `member-x${index}` }));
    // Evict the oldest member when no guest remains.
    await join({ key: KEY, user: "owner-1", owner: true });
    expect(members[0].closeCode).toBe(1013);
    expect(members[1].open).toBe(true);
  });

  it("keeps ten owner sockets and closes the owner's oldest for the eleventh", async (): Promise<void> => {
    const owners = await joinAll(10, () => ({ key: KEY, user: "owner-1", owner: true }));
    await join({ key: KEY, user: "owner-1", owner: true });
    expect(owners[0].closeCode).toBe(1013);
    expect(owners.slice(1).every((socket) => socket.open)).toBe(true);
  });

  it("always admits the OBS overlay with a valid key, also in a room full of signed-out sockets", async (): Promise<void> => {
    const anonymous = await joinAll(90, (index) => ({ key: seat(index) }));
    await joinAll(10, () => ({ key: KEY }));
    await joinAll(100, (index) => ({ key: seat(200 + index), user: `member-${index}` }));
    expect((await subscribe({ key: KEY })).status).toBe(429);
    expect((await subscribe({ key: seat(500) })).status).toBe(503);
    const overlay = await join({ key: KEY, overlay: true });
    expect(state().tagsOf(overlay)).toEqual(["role:owner", "overlay-key", "output:horizontal"]);
    const vertical = await join({ key: KEY, overlay: "vertical" });
    expect(state().tagsOf(vertical)).toEqual(["role:owner", "overlay-key", "output:vertical"]);
    expect(anonymous[0].closeCode).toBe(1013);
    expect(
      state()
        .getWebSockets()
        .filter((socket) => socket.open),
    ).toHaveLength(200);
  });

  it("gives no owner seat for an overlay header that names no output", async (): Promise<void> => {
    for (const value of ["1", "diagonal", ""]) {
      const response = await call("subscribe", {
        headers: { Upgrade: "websocket", "X-Stream-Bullets-Client": KEY, "X-SB-Overlay": value },
      });
      const socket = serverSocketOf((response as Response & { webSocket: unknown }).webSocket);
      expect(state().tagsOf(socket), value).toEqual([`client:${KEY}`, "role:anonymous"]);
    }
  });

  it("drops only the sockets that came in with a revoked overlay key", async (): Promise<void> => {
    const [overlay, broken] = await joinAll(2, () => ({ key: KEY, overlay: true }));
    const owner = await join({ key: KEY, user: "owner-1", owner: true });
    const viewer = await join({ key: seat(1) });
    const vertical = await join({ key: KEY, overlay: "vertical" });
    broken.failSends = true;
    expect((await post("overlay-key", { output: "horizontal" })).status).toBe(204);
    expect(overlay.ofType("unavailable")).toHaveLength(1);
    expect([overlay.closeCode, overlay.closeReason]).toEqual([1001, "Overlay key revoked"]);
    expect(broken.closeCode).toBe(1011);
    // The key of the vertical output did not change: its source stays.
    expect([owner.open, viewer.open, vertical.open]).toEqual([true, true, true]);
    expect(vertical.ofType("unavailable")).toHaveLength(0);
    expect((await post("overlay-key", { output: "vertical" })).status).toBe(204);
    expect([vertical.closeCode, vertical.closeReason]).toEqual([1001, "Overlay key revoked"]);
    expect([owner.open, viewer.open]).toEqual([true, true]);
  });

  it("gives the OBS dock the seat and the data of the owner, never counts it as an OBS source, and closes it alone", async (): Promise<void> => {
    const owner = await join({ key: KEY, user: "owner-1", owner: true });
    const source = await join({ key: KEY, overlay: true });
    // The dock has no account: its key alone gives it the place of the owner.
    const dock = await join({ key: KEY, dock: true });
    // A dock in a browser with the session of the owner has the mark of the dock key too.
    const signedIn = await join({ key: KEY, user: "owner-1", owner: true, dock: true });
    const sources = (socket: FakeSocket): { count: number } | undefined =>
      lastOf<{ sources: { count: number } }>(socket, "overlay")?.sources;
    // The dock gets the OBS sources, as a tab of the owner does. It is not one of them.
    expect(sources(dock)).toMatchObject({ count: 1 });
    expect(sources(owner)).toMatchObject({ count: 1 });
    // A new dock key closes the dock, and no OBS source and no tab of the owner.
    expect((await post("overlay-key", { output: "dock" })).status).toBe(204);
    expect(dock.ofType("unavailable")).toHaveLength(1);
    expect([dock.closeCode, dock.closeReason]).toEqual([1001, "Overlay key revoked"]);
    expect([signedIn.closeCode, signedIn.closeReason]).toEqual([1001, "Overlay key revoked"]);
    expect([owner.open, source.open]).toEqual([true, true]);
    expect(sources(owner)).toMatchObject({ count: 1 });
    // A new overlay key does not close a dock.
    const again = await join({ key: KEY, dock: true });
    expect((await post("overlay-key", { output: "horizontal" })).status).toBe(204);
    expect(again.open).toBe(true);
    expect(source.open).toBe(false);
  });

  it("refuses a key notice that names no output, and closes no socket", async (): Promise<void> => {
    const sources = await joinAll(2, (index) => ({ key: KEY, overlay: index === 0 ? "horizontal" : "vertical" }));
    for (const body of [undefined, {}, { output: "diagonal" }, { output: 1 }, "vertical", null])
      expect((await post("overlay-key", body)).status, JSON.stringify(body)).toBe(400);
    expect((await call("overlay-key", { method: "POST", body: "{" })).status).toBe(400);
    expect(sources.map((socket) => socket.open)).toEqual([true, true]);
  });

  it("counts the OBS sources of each output, and keeps a time for each", async (): Promise<void> => {
    type Sources = {
      count: number;
      seenAt: number | null;
      outputs: Record<Orientation, { count: number; seenAt: number | null }>;
    };
    const owner = await join({ key: KEY, user: "owner-1", owner: true });
    const last = (): Sources | undefined => lastOf<{ sources: Sources }>(owner, "overlay")?.sources;
    const none = { count: 0, seenAt: null };
    expect(last()).toEqual({ ...none, outputs: { horizontal: none, vertical: none } });
    const verticalAt = Date.now();
    const vertical = await join({ key: KEY, overlay: "vertical" });
    expect(last()).toEqual({
      count: 1,
      seenAt: verticalAt,
      outputs: { horizontal: none, vertical: { count: 1, seenAt: verticalAt } },
    });
    vi.setSystemTime(Date.now() + 10_000);
    const horizontalAt = Date.now();
    const [first, second] = await joinAll(2, () => ({ key: KEY, overlay: "horizontal" }));
    expect(last()).toEqual({
      count: 3,
      seenAt: horizontalAt + 1,
      outputs: { horizontal: { count: 2, seenAt: horizontalAt + 1 }, vertical: { count: 1, seenAt: verticalAt } },
    });
    // A source of one output goes away: only the time of that output changes.
    vi.setSystemTime(Date.now() + 10_000);
    const goneAt = Date.now();
    vertical.readyState = 3;
    await room().webSocketClose(vertical as unknown as WebSocket, 1001, "", true);
    expect(last()).toEqual({
      count: 2,
      seenAt: goneAt,
      outputs: { horizontal: { count: 2, seenAt: horizontalAt + 1 }, vertical: { count: 0, seenAt: goneAt } },
    });
    await room().webSocketError(first as unknown as WebSocket, new Error("lost"));
    expect(second.open).toBe(true);
    expect(last()?.outputs).toEqual({
      horizontal: { count: 1, seenAt: goneAt },
      vertical: { count: 0, seenAt: goneAt },
    });
    // The times stay after a restart of the room.
    vi.setSystemTime(Date.now() + 10_000);
    rooms.restart(streamerId);
    const again = await join({ key: KEY, user: "owner-1", owner: true });
    expect(lastOf<{ sources: Sources }>(again, "overlay")?.sources).toEqual({
      count: 0,
      seenAt: goneAt,
      outputs: { horizontal: { count: 0, seenAt: goneAt }, vertical: { count: 0, seenAt: goneAt } },
    });
  });

  it("reads a time and a socket from before the two outputs as horizontal", async (): Promise<void> => {
    type Sources = {
      count: number;
      seenAt: number | null;
      outputs: Record<Orientation, { count: number; seenAt: number | null }>;
    };
    // The room first runs, so it knows its page. Then it starts again with the stored time of an older room.
    (await join({ key: KEY, user: "owner-1", owner: true })).close();
    rooms.restart(streamerId);
    await state().storage.put("overlaySeenAt", 1234);
    // An OBS socket that the older room accepted has no tag for its output.
    const old = new FakeSocket();
    old.serializeAttachment({ expiresAt: Date.now() + 60 * MINUTE, userId: null, openedAt: Date.now() });
    state().acceptWebSocket(old, ["role:owner", "overlay-key"]);
    const owner = await join({ key: KEY, user: "owner-1", owner: true });
    expect(lastOf<{ sources: Sources }>(owner, "overlay")?.sources).toEqual({
      count: 1,
      seenAt: 1234,
      outputs: { horizontal: { count: 1, seenAt: 1234 }, vertical: { count: 0, seenAt: null } },
    });
    // The key of the old socket can be the key of each output: a new key for one output closes it.
    await post("overlay-key", { output: "vertical" });
    expect([old.closeCode, old.closeReason]).toEqual([1001, "Overlay key revoked"]);
  });

  it("tells the owner how many OBS sources are connected and when one was last seen", async (): Promise<void> => {
    type Sources = { count: number; seenAt: number | null };
    // The numbers of the page. The numbers of each output have their own test.
    const sources = (socket: FakeSocket): Sources[] =>
      socket
        .ofType<{ sources?: Sources }>("overlay")
        .flatMap(({ sources }) => (sources ? [{ count: sources.count, seenAt: sources.seenAt }] : []));
    const owner = await join({ key: KEY, user: "owner-1", owner: true });
    const viewer = await join({ key: seat(1) });
    expect(sources(owner)).toEqual([{ count: 0, seenAt: null }]);
    const joinedAt = Date.now();
    const [first, second] = await joinAll(2, () => ({ key: KEY, overlay: true }));
    expect(sources(owner).slice(1)).toEqual([
      { count: 1, seenAt: joinedAt },
      { count: 2, seenAt: joinedAt + 1 },
    ]);
    // A source that closes, and one whose connection fails.
    first.readyState = 3;
    await room().webSocketClose(first as unknown as WebSocket, 1001, "", true);
    expect(sources(owner).at(-1)).toEqual({ count: 1, seenAt: Date.now() });
    vi.setSystemTime(Date.now() + MINUTE);
    const goneAt = Date.now();
    await room().webSocketError(second as unknown as WebSocket, new Error("lost"));
    expect(second.closeCode).toBe(1011);
    expect(sources(owner).at(-1)).toEqual({ count: 0, seenAt: goneAt });
    // Other sockets close without a message. Only the owner's own sockets get one, and a later one gets the stored time.
    await room().webSocketError(viewer as unknown as WebSocket, new Error("lost"));
    expect(sources(owner)).toHaveLength(5);
    expect([...sources(viewer), ...sources(first), ...sources(second)]).toEqual([]);
    vi.setSystemTime(Date.now() + MINUTE);
    rooms.restart(streamerId);
    expect(sources(await join({ key: KEY, user: "owner-1", owner: true }))).toEqual([{ count: 0, seenAt: goneAt }]);
  });

  it("tells the owner when a revoked key or a silent connection ends an OBS source", async (): Promise<void> => {
    const owner = await join({ key: KEY, user: "owner-1", owner: true });
    const counts = (): number[] =>
      owner.ofType<{ sources: { count: number } }>("overlay").map(({ sources }) => sources.count);
    expect((await post("overlay-key", { output: "horizontal" })).status).toBe(204);
    expect(counts()).toEqual([0]);
    await join({ key: KEY, overlay: true });
    expect((await post("overlay-key", { output: "horizontal" })).status).toBe(204);
    expect(counts()).toEqual([0, 1, 0]);
    // The source stops its pings: the room closes it at the next check and tells the owner.
    await join({ key: KEY, overlay: true });
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    state().ping(owner);
    await room().alarm();
    await state().drain();
    expect(counts()).toEqual([0, 1, 0, 1, 0]);
  });

  it("treats an owner header without an account as a signed-out socket", async (): Promise<void> => {
    const response = await call("subscribe", {
      headers: { Upgrade: "websocket", "X-Stream-Bullets-Client": KEY, "X-SB-Owner": "1" },
    });
    const socket = serverSocketOf((response as Response & { webSocket: unknown }).webSocket);
    expect(state().tagsOf(socket)).toEqual([`client:${KEY}`, "role:anonymous"]);
  });
});

describe("live room connections over time", (): void => {
  it("closes sockets that stopped pinging for a minute and keeps the ones that ping", async (): Promise<void> => {
    const quiet = await join();
    const busy = await join({ key: "b".repeat(64) });
    vi.setSystemTime(Date.now() + 50_000);
    state().ping(busy);
    await alarmAfter(MINUTE - 50_000 - 1);
    expect(quiet.open).toBe(true);
    await alarmAfter(1);
    expect([quiet.closeCode, quiet.closeReason]).toEqual([1001, "Live connection idle"]);
    expect(quiet.ofType("unavailable")).toHaveLength(1);
    expect(busy.open).toBe(true);
  });

  it("ends every lease after an hour, also for a socket that keeps pinging", async (): Promise<void> => {
    const opened = Date.now();
    const socket = await join();
    for (let at = opened + 50_000; at < opened + 60 * MINUTE; at += 50_000) {
      vi.setSystemTime(at);
      state().ping(socket);
    }
    vi.setSystemTime(opened + 60 * MINUTE - 1);
    await fireAlarm();
    expect(socket.open).toBe(true);
    await alarmAfter(1);
    expect([socket.closeCode, socket.closeReason]).toEqual([1001, "Live connection lease expired"]);
  });

  it("treats a socket with an unreadable lease as expired and signed out", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    const socket = await join({ user: "player-1" });
    socket.serializeAttachment({ expiresAt: "later" });
    expect(await tap(socket, id, 1, 1)).toEqual({ type: "mash-denied", id, reason: "sign-in" });
    state().ping(socket);
    await fireAlarm();
    expect(socket.closeReason).toBe("Live connection lease expired");
  });

  it("closes a socket the runtime reports as failed", async (): Promise<void> => {
    const socket = await join();
    await room().webSocketError(socket as unknown as WebSocket, new Error("reset"));
    expect([socket.closeCode, socket.closeReason]).toEqual([1011, "Live connection failed"]);
  });

  it("closes a socket whose send fails instead of throwing", async (): Promise<void> => {
    const socket = await join();
    socket.failSends = true;
    expect((await post("overlay")).status).toBe(204);
    expect(socket.closeCode).toBe(1011);
  });
});

describe("live room snapshots", (): void => {
  it("sends current votes at subscribe and pushes each refresh to every viewer", async (): Promise<void> => {
    const id = await rows.addPoll();
    await rows.vote(id, 1);
    const first = await join();
    const second = await join({ key: "b".repeat(64) });
    expect(first.messages<LiveSnapshot>()[0]).toMatchObject({
      type: "snapshot",
      revision: 1,
      polls: [{ id, kind: "choice", options: ["First", "Second"], counts: [0, 1], total: 1, revealed: false }],
    });
    await rows.vote(id, 0);
    expect((await post("refresh")).status).toBe(204);
    for (const socket of [first, second]) {
      expect(lastOf<LiveSnapshot>(socket, "snapshot")).toMatchObject({ revision: 2, polls: [{ counts: [1, 1] }] });
    }
  });

  it("sends viewer polls to the page, but to the OBS overlay only the one that the owner put on air", async (): Promise<void> => {
    const own = await rows.addPoll("choice", null, 1);
    const viewerPoll = await rows.addPoll("choice", null, 2);
    await database.db.prepare("UPDATE entries SET author_id='viewer' WHERE id=?").bind(viewerPoll).run();
    const viewer = await join();
    const obs = await join({ key: "b".repeat(64), overlay: true });
    const ids = (socket: FakeSocket): string[] | undefined =>
      lastOf<LiveSnapshot>(socket, "snapshot")?.polls.map((poll) => poll.id);
    expect(viewer.messages<LiveSnapshot>()[0].polls).toMatchObject([
      { id: viewerPoll, byOwner: false },
      { id: own, byOwner: true },
    ]);
    expect(ids(obs)).toEqual([own]);
    await rows.vote(viewerPoll, 0);
    expect((await post("refresh")).status).toBe(204);
    expect(ids(viewer)).toEqual([viewerPoll, own]);
    expect(ids(obs)).toEqual([own]);

    // The owner picks the viewer poll with "A specific poll" and takes it on air.
    await database.db
      .prepare(
        `INSERT INTO overlay_state (streamer_id, air, preview, position, size, instant, show_results, message, message_style, revision)
        VALUES (?, ?, ?, 'lower', 'm', 0, 1, '', 'info', 1)`,
      )
      .bind(streamerId, JSON.stringify({ type: "poll", ref: viewerPoll }), JSON.stringify({ type: "auto", ref: null }))
      .run();
    expect((await post("overlay")).status).toBe(204);
    await rows.vote(viewerPoll, 1);
    expect((await post("refresh")).status).toBe(204);
    expect(lastOf<LiveSnapshot>(obs, "snapshot")?.polls).toMatchObject([
      { id: viewerPoll, byOwner: false, total: 2 },
      { id: own, byOwner: true },
    ]);
  });

  it("keeps an older open poll in the snapshot when the newest entry is a finished battle", async (): Promise<void> => {
    const open = await rows.addPoll("choice", null, 1);
    const newer: string[] = [];
    for (let index = 0; index < 50; index += 1) newer.push(await rows.addPoll("choice", null, 10 + index));
    await database.db
      .prepare("UPDATE entries SET revealed=1 WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(newer))
      .run();
    const battle = await rows.addBattle({}, { startsAt: Date.now() - 60_000, endsAt: Date.now() - 30_000 });
    await database.db.prepare("UPDATE entry_mash SET phase='finished' WHERE entry_id=?").bind(battle).run();
    const socket = await join();
    const ids = socket.messages<LiveSnapshot>()[0].polls.map((poll) => poll.id);
    expect(ids).toContain(open);
    expect(ids[0]).toBe(battle);
  });

  it("answers a burst of refresh requests with one more snapshot, not one per request", async (): Promise<void> => {
    const id = await rows.addPoll();
    const socket = await join();
    const before = socket.ofType("snapshot").length;
    await rows.vote(id, 1);
    const answers = await Promise.all(Array.from({ length: 10 }, () => post("refresh")));
    expect(answers.map((answer) => answer.status)).toEqual(Array.from({ length: 10 }, () => 204));
    expect(socket.ofType("snapshot").length - before).toBeLessThanOrEqual(2);
    expect(lastOf<LiveSnapshot>(socket, "snapshot")).toMatchObject({ polls: [{ counts: [0, 1] }] });
  });

  it("answers each refresh request with its own round, not with the rounds queued after it", async (): Promise<void> => {
    await rows.addPoll();
    const socket = await join();
    let release = (): void => undefined;
    faults.fail(
      /WITH recent AS/,
      new Promise<void>((resolve): void => {
        release = resolve;
      }),
    );
    const first = post("refresh");
    // `vi.waitFor` moves the fake timers. The ticker of the room then starts the query, and not this call.
    await faults.whenHeld();
    expect(faults.held()).toBe(1);
    const second = post("refresh");
    faults.heal();
    release();
    // After the failed round drops a viewer, the queued request gets a fresh round.
    expect((await first).status).toBe(503);
    expect((await second).status).toBe(204);
    expect(socket.ofType("unavailable")).toHaveLength(1);
  });

  it("reloads the overlay at a resync when only the overlay changed", async (): Promise<void> => {
    const socket = await join();
    // Lost room notification: only overlay_state.revision advances.
    await database.db
      .prepare(
        `INSERT INTO overlay_state (streamer_id, air, preview, position, size, instant, show_results, message, message_style, revision)
        VALUES (?, '{"type":"message","ref":null}', '{"type":"message","ref":null}', 'top', 'l', 0, 1, 'BRB 5 min', 'info', 1)`,
      )
      .bind(streamerId)
      .run();
    await alarmAfter(15_000);
    expect(lastOf<LiveSnapshot>(socket, "snapshot")?.overlay).toMatchObject({ revision: 1, message: "BRB 5 min" });
  });

  it("selects the remaining older open poll after the selected poll expires", async (): Promise<void> => {
    const now = Date.now();
    const remaining = await rows.addPoll("choice", null, now - 100_000);
    const expiring = await rows.addPoll("choice", now + 5_000, now - 90_000);
    for (let index = 0; index < 50; index += 1) {
      await rows.addPoll("choice", now - 1, now - 50_000 + index);
    }
    const socket = await join({ overlay: true });
    expect(lastOf<LiveSnapshot>(socket, "snapshot")?.polls.map((poll) => poll.id)).toContain(expiring);
    expect(lastOf<LiveSnapshot>(socket, "snapshot")?.polls.map((poll) => poll.id)).not.toContain(remaining);
    // Advance the real D1 deadline alongside the fake room clock.
    await database.db
      .prepare("UPDATE entries SET ends_at = ? WHERE id = ?")
      .bind(now - 1, expiring)
      .run();
    await alarmAfter(5_000);
    expect(lastOf<LiveSnapshot>(socket, "snapshot")?.polls.map((poll) => poll.id)).toContain(remaining);
  });

  it("retries failed battle recovery after restart without viewers", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    await tap(await join({ user: "player-1" }), id, 4, 1);
    vi.clearAllTimers();
    rooms.restart(streamerId);
    await state().ready;
    faults.fail(/SELECT m.entry_id AS id/);
    const log = vi.spyOn(console, "error").mockImplementation((): void => {});
    try {
      await alarmAfter(10_000);
      expect(state().storage.alarm).toBe(Date.now() + 15_000);
      faults.heal();
      await alarmAfter(15_000);
      expect(await rows.battleRow(id)).toEqual({ phase: "finished", winner: 0 });
      expect(await rows.storedTaps(id)).toEqual([{ user_id: "player-1", side: 0, taps: 4 }]);
    } finally {
      faults.heal();
      log.mockRestore();
    }
  });

  it("reuses the last snapshot at a resync when the page has not changed", async (): Promise<void> => {
    const id = await rows.addPoll();
    const socket = await join();
    faults.fail(/WITH recent AS/);
    await alarmAfter(15_000);
    // A fresh resync must require no poll query, which would fail.
    expect(socket.open).toBe(true);
    expect(socket.ofType("snapshot")).toHaveLength(2);
    faults.heal();
    await rows.vote(id, 0);
    await alarmAfter(15_000);
    expect(lastOf<LiveSnapshot>(socket, "snapshot")).toMatchObject({ polls: [{ counts: [1, 0] }] });
  });

  it("hides the counts of a binary poll until it is revealed", async (): Promise<void> => {
    const id = await rows.addPoll("binary");
    await database.db.prepare("UPDATE entries SET binary_labels=? WHERE id=?").bind('["No","Yes"]', id).run();
    await rows.vote(id, 0);
    const socket = await join();
    expect(socket.messages<LiveSnapshot>()[0].polls[0]).toMatchObject({
      kind: "binary",
      options: ["No", "Yes"],
      counts: null,
      total: 1,
    });
    await database.db.prepare("UPDATE entries SET revealed = 1 WHERE id = ?").bind(id).run();
    await rows.vote(id, 1);
    await post("refresh");
    expect(lastOf<LiveSnapshot>(socket, "snapshot")?.polls[0]).toMatchObject({ revealed: true, counts: [1, 1] });
  });

  it("never goes back to an older revision than it already sent", async (): Promise<void> => {
    const kept = await rows.addPoll();
    await rows.vote(kept, 0);
    const socket = await join();
    await rows.addPoll();
    await database.db.prepare("UPDATE streamers SET revision = 0 WHERE id = ?").bind(streamerId).run();
    await post("refresh");
    expect(lastOf<LiveSnapshot>(socket, "snapshot")).toMatchObject({ revision: 1, polls: [{ id: kept }] });
  });

  it("repairs a missed refresh at the resync of a quiet room, once a minute", async (): Promise<void> => {
    // A poll without an end time keeps the room quiet: it can stay open for days.
    const id = await rows.addPoll();
    const socket = await join();
    const opened = Date.now();
    expect(state().storage.alarm).toBe(opened + IDLE_RESYNC_MS);
    await rows.vote(id, 1);
    // The client pings every 20 seconds; the runtime answers without waking the room.
    state().ping(socket, opened + IDLE_RESYNC_MS - 20_000);
    await alarmAfter(IDLE_RESYNC_MS);
    expect(lastOf<LiveSnapshot>(socket, "snapshot")?.polls[0].counts).toEqual([0, 1]);
    expect(state().storage.alarm).toBe(Date.now() + IDLE_RESYNC_MS);
  });

  it("resyncs every 15 seconds while a timed poll takes votes, then once a minute", async (): Promise<void> => {
    const endsAt = Date.now() + 40_000;
    const id = await rows.addPoll("choice", endsAt);
    const socket = await join();
    expect(state().storage.alarm).toBe(Date.now() + RESYNC_INTERVAL_MS);
    await rows.vote(id, 1);
    await alarmAfter(RESYNC_INTERVAL_MS);
    expect(lastOf<LiveSnapshot>(socket, "snapshot")?.polls[0].counts).toEqual([0, 1]);
    // The poll ends before the next 15 second resync: the room wakes at its end, then rests.
    await alarmAfter(RESYNC_INTERVAL_MS);
    expect(state().storage.alarm).toBe(endsAt);
    await alarmAfter(endsAt - Date.now());
    expect(state().storage.alarm).toBe(Date.now() + IDLE_RESYNC_MS);
  });

  it("wakes at a poll's end when that comes before the next resync", async (): Promise<void> => {
    const endsAt = Date.now() + 5_000;
    await rows.addPoll("choice", endsAt);
    await rows.addPoll("choice", Date.now() - 1);
    await join();
    expect(state().storage.alarm).toBe(endsAt);
  });

  it("keeps an earlier alarm, and clears it when the last socket closes", async (): Promise<void> => {
    await state().storage.setAlarm(Date.now() + 1_000);
    const socket = await join();
    expect(state().storage.alarm).toBe(Date.now() + 1_000);
    socket.close(1000, "Gone");
    await room().webSocketClose(socket as unknown as WebSocket, 1000, "Gone", true);
    expect(state().storage.alarm).toBeNull();
  });

  it("brings a later alarm forward to the next resync", async (): Promise<void> => {
    await state().storage.setAlarm(Date.now() + 2 * IDLE_RESYNC_MS);
    await join();
    expect(state().storage.alarm).toBe(Date.now() + IDLE_RESYNC_MS);
  });

  it("does no snapshot work for a refresh with nobody watching, and sleeps with no alarm", async (): Promise<void> => {
    await database.db.prepare("DELETE FROM streamers WHERE id = ?").bind(streamerId).run();
    expect((await post("refresh")).status).toBe(204);
    expect(state().storage.alarm).toBeNull();
  });

  it("does nothing on an alarm before it served any page", async (): Promise<void> => {
    await state().storage.setAlarm(Date.now());
    await fireAlarm();
    expect(state().storage.alarm).toBeNull();
  });

  it("tells viewers the stream is unavailable when the page row is gone", async (): Promise<void> => {
    const socket = await join();
    await database.db.prepare("DELETE FROM streamers WHERE id = ?").bind(streamerId).run();
    const refreshed = await post("refresh");
    expect(refreshed.status).toBe(503);
    expect(await refreshed.json()).toEqual({ error: "Live updates unavailable" });
    expect(socket.ofType("unavailable")).toHaveLength(1);
    expect(socket.closeCode).toBe(1011);
  });

  it("logs a failing resync, drops the sockets so they reconnect, and still sets the next alarm", async (): Promise<void> => {
    const socket = await join();
    const battle = await rows.addBattle({}, { endsAt: Date.now() + 30_000 });
    await post("mash", { id: battle });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    faults.fail(/FROM streamers/);
    await alarmAfter(15_000);
    expect(log.mock.calls).toContainEqual(["live_resync_failed", { cause: "Error" }]);
    expect(socket.ofType("unavailable")).toHaveLength(1);
    // A failed alarm must still schedule the battle deadline.
    expect(state().storage.alarm).not.toBeNull();
    log.mockRestore();
  });

  it("refuses to send a snapshot with malformed stored options", async (): Promise<void> => {
    const id = await rows.addPoll();
    await database.db.prepare("UPDATE entries SET options = ? WHERE id = ?").bind('{"not":"options"}', id).run();
    expect((await subscribe()).status).toBe(503);
    expect(state().accepted).toHaveLength(0);
  });

  it("closes every socket of a suspended page and refuses new ones", async (): Promise<void> => {
    const socket = await join();
    await database.db.prepare("UPDATE streamers SET status = 'suspended' WHERE id = ?").bind(streamerId).run();
    expect((await post("refresh")).status).toBe(204);
    expect(socket.ofType("unavailable")).toHaveLength(1);
    expect([socket.closeCode, socket.closeReason]).toEqual([1011, "Live updates unavailable"]);
    const again = await subscribe();
    expect(again.status).toBe(404);
    expect(await again.json()).toEqual({ error: "Stream not found" });
  });

  it("closes the sockets of a page suspended between refreshes at the next alarm", async (): Promise<void> => {
    const socket = await join();
    await database.db.prepare("UPDATE streamers SET status = 'suspended' WHERE id = ?").bind(streamerId).run();
    await alarmAfter(15_000);
    expect(socket.closeCode).toBe(1011);
  });

  it("sends a changed overlay to every viewer of this page only", async (): Promise<void> => {
    const socket = await join();
    const page = streamerId;
    streamerId = crypto.randomUUID();
    await database.db.prepare("INSERT INTO streamers (id) VALUES (?)").bind(streamerId).run();
    const other = await join();
    await database.db
      .prepare(
        `INSERT INTO overlay_state (streamer_id, air, preview, position, size, instant, show_results, message, message_style, revision, layers)
        VALUES (?, '{"type":"message","ref":null}', '{"type":"message","ref":null}', 'top', 'l', 0, 1, 'BRB 5 min', 'info', 3, ?)`,
      )
      .bind(streamerId, JSON.stringify({ chat: { enabled: true, hideCommands: false } }))
      .run();
    expect((await post("overlay")).status).toBe(204);
    const update = lastOf<{ overlay: Record<string, unknown> }>(other, "overlay");
    // The row is from before the overlay studio: the message on air is now the message layer, so it is public.
    expect(update?.overlay).toMatchObject({ showResults: true, message: "BRB 5 min", revision: 3 });
    // OBS shows and hides layers from this message, without a reload. The chat keeps its old default cells. The top
    // bar at size L goes to the free space beside the chat.
    expect(update?.overlay.layers).toEqual({
      ...DEFAULT_LAYERS,
      chat: { ...DEFAULT_LAYERS.chat, enabled: true, hideCommands: false },
      cells: {
        horizontal: { ...emptyCells(), chat: { c: 0, r: 0, w: 10, h: 14 }, message: { c: 10, r: 0, w: 22, h: 6 } },
        vertical: { ...emptyCells(), chat: { c: 0, r: 16, w: 18, h: 10 }, message: { c: 0, r: 0, w: 18, h: 6 } },
      },
    });
    // The chat test end time reaches OBS the same way: 0 is no test.
    expect(update?.overlay.chatTestUntil).toBe(0);
    for (const key of ["air", "preview", "position", "size", "instant"])
      expect(update?.overlay).not.toHaveProperty(key);
    streamerId = page;
    expect(socket.ofType("overlay")).toEqual([]);
  });
});

describe("live room tap messages", (): void => {
  it("closes sockets that send anything but a well-formed tap", async (): Promise<void> => {
    const id = crypto.randomUUID();
    const good = { t: "tap", id, n: 1, assisted: false, seq: 1 };
    const bad: (string | ArrayBuffer)[] = [
      new ArrayBuffer(4),
      JSON.stringify({ ...good, pad: "x".repeat(256) }),
      "{not json",
      "null",
      "7",
      JSON.stringify({ ...good, t: "vote" }),
      JSON.stringify({ ...good, id: "not-a-uuid" }),
      JSON.stringify({ ...good, id: 5 }),
      JSON.stringify({ ...good, n: 0 }),
      JSON.stringify({ ...good, n: 1.5 }),
      JSON.stringify({ ...good, n: "1" }),
      JSON.stringify({ ...good, assisted: 1 }),
      JSON.stringify({ ...good, seq: -1 }),
      JSON.stringify({ ...good, seq: 0.5 }),
      JSON.stringify({ ...good, seq: "1" }),
    ];
    for (const message of bad) {
      const socket = await join({ key: "b".repeat(64) });
      await room().webSocketMessage(socket as unknown as WebSocket, message);
      expect([
        (typeof message === "string" ? message : "binary message").slice(0, 40),
        socket.closeCode,
        socket.closeReason,
      ]).toEqual([
        (typeof message === "string" ? message : "binary message").slice(0, 40),
        1008,
        "Unsupported message",
      ]);
    }
    const socket = await join();
    await room().webSocketMessage(socket as unknown as WebSocket, JSON.stringify(good));
    expect(socket.open).toBe(true);
  });

  it("refuses taps from signed-out sockets and from accounts without a valid side", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-3": 3 });
    expect(await tap(await join(), id, 1, 1)).toEqual({ type: "mash-denied", id, reason: "sign-in" });
    expect(await tap(await join({ user: "nobody" }), id, 1, 1)).toEqual({ type: "mash-denied", id, reason: "pick" });
    // Stale side 3 from before a battle changed to two sides.
    expect(await tap(await join({ user: "player-3" }), id, 1, 1)).toMatchObject({ reason: "pick" });
  });

  it("stops the taps of a player blocked or restricted during a battle, and keeps a side when a recheck fails", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 }, { endsAt: Date.now() + 60_000 });
    const socket = await join({ user: "player-1" });
    const later = (): void => {
      vi.setSystemTime(Date.now() + SIDE_RECHECK_MS);
    };
    expect(await tap(socket, id, 1, 1)).toMatchObject({ type: "mash-ack", accepted: 1 });
    await database.db
      .prepare("INSERT INTO page_blocks (streamer_id, user_id) VALUES (?, 'player-1')")
      .bind(streamerId)
      .run();
    // The cached side still counts until the recheck.
    expect(await tap(socket, id, 1, 2)).toMatchObject({ type: "mash-ack" });
    later();
    expect(await tap(socket, id, 1, 3)).toEqual({ type: "mash-denied", id, reason: "pick" });
    await database.db.prepare("DELETE FROM page_blocks").run();
    later();
    expect(await tap(socket, id, 1, 4)).toMatchObject({ type: "mash-ack" });
    // A failed recheck keeps the side it had.
    faults.fail(/SELECT choice FROM entry_votes/);
    later();
    expect(await tap(socket, id, 1, 5)).toMatchObject({ type: "mash-ack" });
    faults.heal();
    await database.db.prepare("INSERT INTO account_restrictions (user_id) VALUES ('player-1')").run();
    try {
      later();
      expect(await tap(socket, id, 1, 6)).toEqual({ type: "mash-denied", id, reason: "pick" });
    } finally {
      await database.db.prepare("DELETE FROM account_restrictions").run();
    }
  });

  it("refuses taps before the start, after the end, on a frozen page and for an unknown battle", async (): Promise<void> => {
    const soon = await rows.addBattle({ "player-1": 0 }, { phase: "countdown", startsAt: Date.now() + 3_000 });
    const over = await rows.addBattle({ "player-1": 0 }, { startsAt: Date.now() - 20_000, endsAt: Date.now() - 1 });
    const socket = await join({ user: "player-1" });
    for (const id of [soon, over, crypto.randomUUID()])
      expect(await tap(socket, id, 1, 1)).toEqual({ type: "mash-denied", id, reason: "closed" });
    await database.db.prepare("UPDATE streamers SET status = 'frozen' WHERE id = ?").bind(streamerId).run();
    const live = await rows.addBattle({ "player-1": 0 });
    expect(await tap(socket, live, 1, 1)).toMatchObject({ reason: "closed" });
  });

  it("drops tap messages above the budget of an account before any D1 read", async (): Promise<void> => {
    const reads = vi.spyOn(faults.db, "batch");
    const lookups = (): number => reads.mock.calls.length;
    // Two sockets of one account share the budget: ten messages in the first second, then ten each second.
    const first = await join({ user: "flooder" });
    const second = await join({ user: "flooder" });
    const before = lookups();
    const replies: (Reply | undefined)[] = [];
    for (let index = 0; index < 40; index += 1)
      replies.push(await tap(index % 2 ? second : first, crypto.randomUUID(), 1, index + 1));
    // Each admitted message reads one unknown battle; a refused one reads nothing and gets no answer.
    expect(lookups() - before).toBe(10);
    expect(replies.filter((reply: Reply | undefined): boolean => reply?.type === "mash-denied")).toHaveLength(10);
    expect(replies.slice(10)).toEqual(Array.from({ length: 30 }, (): undefined => undefined));
    vi.setSystemTime(Date.now() + 100);
    await tap(first, crypto.randomUUID(), 1, 100);
    expect(lookups() - before).toBe(11);
    // Another account has its own budget.
    const other = await join({ user: "other" });
    const joined = lookups();
    await tap(other, crypto.randomUUID(), 1, 1);
    expect(lookups() - joined).toBe(1);
  });

  it("drops tap messages while the room already waits on many, before any D1 read", async (): Promise<void> => {
    const sockets: FakeSocket[] = [];
    for (let index = 0; index < 20; index += 1)
      sockets.push(await join({ user: `player-${index}`, key: String(index).padStart(64, "c") }));
    // The battle reads wait until the test releases them.
    let release: () => void = (): void => undefined;
    faults.fail(
      /FROM entry_mash m JOIN/,
      new Promise<void>((resolve): void => {
        release = resolve;
      }),
    );
    // 100 messages within the budget of their accounts, each for a battle the room must read.
    const handled = sockets.flatMap((socket: FakeSocket) =>
      Array.from({ length: 5 }, (_: unknown, index: number) =>
        room().webSocketMessage(
          socket as unknown as WebSocket,
          JSON.stringify({ t: "tap", id: crypto.randomUUID(), n: 1, assisted: false, seq: index + 1 }),
        ),
      ),
    );
    // The fake timers hold setInterval, so wait on real timeouts for the reads to start.
    for (let wait = 0; wait < 100 && faults.held() < MAX_PENDING_MESSAGES; wait += 1)
      await new Promise((resolve): void => {
        setTimeout(resolve, 10);
      });
    await new Promise((resolve): void => {
      setTimeout(resolve, 50);
    });
    expect(faults.held()).toBe(MAX_PENDING_MESSAGES);
    release();
    await Promise.allSettled(handled);
    expect(faults.held()).toBe(0);
    faults.heal();
  });

  it("remembers for two seconds that a battle is not live", async (): Promise<void> => {
    const id = await rows.addPoll();
    const socket = await join({ user: "player-1" });
    expect(await tap(socket, id, 1, 1)).toMatchObject({ reason: "closed" });
    await database.db.batch([
      database.db.prepare("INSERT OR IGNORE INTO user (id) VALUES ('player-1')"),
      database.db.prepare("INSERT INTO entry_votes (entry_id, user_id, choice) VALUES (?, 'player-1', 0)").bind(id),
      database.db
        .prepare(
          "INSERT INTO entry_mash (entry_id, duration_s, phase, starts_at, ends_at) VALUES (?, 10, 'live', ?, ?)",
        )
        .bind(id, Date.now(), Date.now() + 10_000),
    ]);
    vi.setSystemTime(Date.now() + 1_999);
    expect(await tap(socket, id, 1, 2)).toMatchObject({ reason: "closed" });
    vi.setSystemTime(Date.now() + 1);
    expect(await tap(socket, id, 1, 3)).toMatchObject({ type: "mash-ack", accepted: 1 });
  });

  it("forgets a not-live battle at once when the API says it started", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 }, { phase: "countdown", startsAt: Date.now() + 60_000 });
    const socket = await join({ user: "player-1" });
    await database.db.prepare("DELETE FROM entry_mash WHERE entry_id = ?").bind(id).run();
    expect(await tap(socket, id, 1, 1)).toMatchObject({ reason: "closed" });
    await database.db
      .prepare("INSERT INTO entry_mash (entry_id, duration_s, phase, starts_at, ends_at) VALUES (?, 10, 'live', ?, ?)")
      .bind(id, Date.now(), Date.now() + 10_000)
      .run();
    expect((await post("mash", { id })).status).toBe(204);
    expect(await tap(socket, id, 1, 2)).toMatchObject({ type: "mash-ack" });
  });

  it("refuses a battle notice without a battle id", async (): Promise<void> => {
    for (const body of ["not json", { id: 7 }, { id: "not-a-uuid" }, null]) {
      const response = await call("mash", {
        method: "POST",
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
      expect(await response.json()).toEqual({ error: "Invalid battle" });
    }
  });
});

describe("live room token bucket", (): void => {
  it("holds one account to 15 taps a second across all of its sockets", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0, "player-2": 1 });
    const first = await join({ user: "player-1" });
    const second = await join({ key: "b".repeat(64), user: "player-1" });
    expect(await tap(first, id, 500, 1)).toEqual({ type: "mash-ack", id, mine: 15, accepted: 15 });
    expect(await tap(second, id, 20, 1)).toEqual({ type: "mash-ack", id, mine: 15, accepted: 0 });
    expect(await tap(await join({ key: "c".repeat(64), user: "player-2" }), id, 4, 1)).toMatchObject({ accepted: 4 });
    vi.setSystemTime(Date.now() + 400);
    expect(await tap(second, id, 20, 2)).toMatchObject({ accepted: 6, mine: 21 });
  });

  it("keeps a used bucket when the account reconnects within a second", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    const first = await join({ user: "player-1" });
    expect(await tap(first, id, 20, 1)).toMatchObject({ accepted: 15 });
    first.close(1000, "Bye");
    await room().webSocketClose(first as unknown as WebSocket, 1000, "Bye", true);
    const second = await join({ key: "b".repeat(64), user: "player-1" });
    expect(await tap(second, id, 20, 1)).toMatchObject({ accepted: 0 });
    second.close(1000, "Bye");
    await room().webSocketClose(second as unknown as WebSocket, 1000, "Bye", true);
    vi.setSystemTime(Date.now() + 1_000);
    const third = await join({ key: "c".repeat(64), user: "player-1" });
    expect(await tap(third, id, 20, 1)).toMatchObject({ accepted: 15 });
  });

  it("holds assisted tapping to 6 taps a second", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 1 });
    expect(await tap(await join({ user: "player-1" }), id, 20, 1, true)).toMatchObject({ accepted: 6 });
  });

  it("never counts a batch number the socket already sent", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    const socket = await join({ user: "player-1" });
    expect(await tap(socket, id, 2, 5)).toMatchObject({ accepted: 2, mine: 2 });
    expect(await tap(socket, id, 2, 5)).toBeUndefined();
    expect(await tap(socket, id, 2, 4)).toBeUndefined();
    expect(await tap(socket, id, 1, 6)).toMatchObject({ accepted: 1, mine: 3 });
    // Batch numbers restart on each socket, including the same account.
    expect(await tap(await join({ key: "b".repeat(64), user: "player-1" }), id, 1, 0)).toMatchObject({ mine: 4 });
  });

  it("looks a side up again after a failed lookup, and stays silent for the failed batch", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    const socket = await join({ user: "player-1" });
    await post("mash", { id });
    faults.fail(/FROM entry_votes/);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await tap(socket, id, 2, 1)).toBeUndefined();
    expect(errors).toHaveBeenCalledWith("mash_side_lookup_failed");
    faults.heal();
    expect(await tap(socket, id, 2, 2)).toMatchObject({ type: "mash-ack", accepted: 2 });
    errors.mockRestore();
  });

  it("looks a side up once for overlapping batches", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    const first = await join({ user: "player-1" });
    const second = await join({ key: "b".repeat(64), user: "player-1" });
    await post("mash", { id });
    const lookups = vi.spyOn(faults.db, "prepare");
    await Promise.all([tap(first, id, 1, 1), tap(second, id, 1, 1)]);
    const sideQueries = lookups.mock.calls.filter(([sql]) => sql.includes("FROM entry_votes"));
    expect(sideQueries).toHaveLength(1);
    expect(lastOf<Reply>(second, "mash-ack")).toMatchObject({ mine: 2 });
  });
});

describe("live room battles", (): void => {
  it("broadcasts live totals with players, assisted players and taps a second", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0, "player-2": 1 });
    const one = await join({ user: "player-1" });
    const two = await join({ key: "b".repeat(64), user: "player-2" });
    await tap(one, id, 3, 1);
    await tap(two, id, 2, 1, true);
    await alarmAfter(MASH_TICK_MS);
    expect(lastOf<Tick>(two, "mash")).toMatchObject({
      id,
      phase: "live",
      totals: [3, 2],
      players: 2,
      assisted: 1,
      tps: 5,
      left: 10,
    });
    // Late joiners must see journaled taps before D1 flush.
    const late = await join({ key: "c".repeat(64) });
    expect(late.messages<LiveSnapshot>()[0].polls[0].mash).toMatchObject({ totals: [3, 2], players: 2, assisted: 1 });
  });

  it("sends a tick only for a change, and every fifth tick regardless", async (): Promise<void> => {
    await rows.addBattle({});
    const socket = await join();
    const ticks = (): number => socket.ofType("mash").length;
    await alarmAfter(MASH_TICK_MS);
    expect(ticks()).toBe(1);
    for (let index = 0; index < 3; index += 1) await fireAlarm();
    expect(ticks()).toBe(1);
    await fireAlarm();
    expect(ticks()).toBe(2);
  });

  it("runs the 5 Hz ticker while a battle runs and stops it when the battle is gone", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    const socket = await join({ user: "player-1" });
    await tap(socket, id, 1, 1);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(MASH_TICK_MS);
    await vi.waitFor(() => expect(socket.ofType("mash")).toHaveLength(1));
    await database.db.prepare("UPDATE entry_mash SET phase = 'setup' WHERE entry_id = ?").bind(id).run();
    await post("mash", { id });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for the original stalled tick before resetting test live state", async (): Promise<void> => {
    const testEnv = {
      DB: database.db,
      APP_ENV: "test",
      APP_ORIGIN: "https://test.streambullets.com",
      TEST_ACCESS_SECRET: "test-only-access-secret-with-at-least-32-bytes",
      BETTER_AUTH_SECRET: "test-authentication-secret-with-at-least-32-bytes",
      TEST_DATABASE_ID: "e475eb5b-db31-43bd-8692-5926711e8faa",
      ADMIN_EMAILS: "admin@example.test",
    } as AppEnv;
    rooms = new RoomNamespace((roomState) => new PollRoom(roomState as unknown as DurableObjectState, testEnv));
    testEnv.POLL_ROOMS = rooms as unknown as DurableObjectNamespace;
    const id = await rows.addBattle({ "player-1": 0 });
    const socket = await join({ user: "player-1" });
    await tap(socket, id, 2, 1);
    const deferred = deferredDatabaseOperation(database.db, "batch");
    testEnv.DB = deferred.db;
    vi.setSystemTime(Date.now() + MASH_FLUSH_MS);
    vi.advanceTimersByTime(MASH_TICK_MS);
    await deferred.started;
    vi.advanceTimersByTime(MASH_TICK_MS);
    let resetDone = false;
    const reset = post("test-reset").then((response): Response => {
      resetDone = true;
      return response;
    });
    try {
      await new Promise<void>((resolve): void => {
        setTimeout(resolve, 10);
      });
      expect(resetDone).toBe(false);
    } finally {
      deferred.release();
      await deferred.completed;
      await reset;
    }
    expect((await reset).status).toBe(204);
    expect(await rows.storedTaps(id)).toEqual([{ user_id: "player-1", side: 0, taps: 2 }]);
    expect(state().storage.sql.exec("SELECT * FROM tap_journal").toArray()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drains a successful side lookup before clearing the test tap journal", async (): Promise<void> => {
    const testEnv = {
      DB: database.db,
      APP_ENV: "test",
      APP_ORIGIN: "https://test.streambullets.com",
      TEST_ACCESS_SECRET: "test-only-access-secret-with-at-least-32-bytes",
      BETTER_AUTH_SECRET: "test-authentication-secret-with-at-least-32-bytes",
      TEST_DATABASE_ID: "e475eb5b-db31-43bd-8692-5926711e8faa",
      ADMIN_EMAILS: "admin@example.test",
    } as AppEnv;
    rooms = new RoomNamespace((roomState) => new PollRoom(roomState as unknown as DurableObjectState, testEnv));
    testEnv.POLL_ROOMS = rooms as unknown as DurableObjectNamespace;
    const id = await rows.addBattle({ "player-1": 0 });
    const socket = await join({ user: "player-1" });
    const deferred = deferredDatabaseOperation(database.db, "side");
    testEnv.DB = deferred.db;
    const pendingTap = tap(socket, id, 2, 1);
    await deferred.started;
    let resetDone = false;
    const reset = post("test-reset").then((response): Response => {
      resetDone = true;
      return response;
    });
    try {
      await new Promise<void>((resolve): void => {
        setTimeout(resolve, 10);
      });
      expect(resetDone).toBe(false);
    } finally {
      deferred.release();
      await deferred.completed;
      await pendingTap;
      await reset;
    }
    expect((await reset).status).toBe(204);
    expect(state().storage.sql.exec("SELECT * FROM tap_journal").toArray()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("logs a failed tick and keeps ticking", async (): Promise<void> => {
    const id = await rows.addBattle({}, { phase: "countdown", startsAt: Date.now() + 100 });
    const socket = await join();
    await post("mash", { id });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    faults.fail(/SET phase='live'/);
    vi.advanceTimersByTime(MASH_TICK_MS);
    await vi.waitFor(() => expect(errors).toHaveBeenCalledWith("mash_tick_failed"));
    faults.heal();
    vi.advanceTimersByTime(MASH_TICK_MS);
    await vi.waitFor(() => expect(lastOf<Tick>(socket, "mash")?.phase).toBe("live"));
    errors.mockRestore();
  });

  it("writes taps to D1 once a second, never sooner", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    const socket = await join({ user: "player-1" });
    await tap(socket, id, 3, 1);
    await alarmAfter(MASH_FLUSH_MS - 1);
    expect(await rows.storedTaps(id)).toEqual([]);
    await alarmAfter(1);
    expect(await rows.storedTaps(id)).toEqual([{ user_id: "player-1", side: 0, taps: 3 }]);
    await tap(socket, id, 2, 2, true);
    await alarmAfter(MASH_FLUSH_MS);
    const stored = await database.db
      .prepare("SELECT taps, assisted_taps FROM mash_taps WHERE entry_id = ?")
      .bind(id)
      .first();
    expect(stored).toEqual({ taps: 5, assisted_taps: 2 });
  });

  it("writes the acknowledged taps of a player blocked before the next write", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 }, { endsAt: Date.now() + 60_000 });
    const socket = await join({ user: "player-1" });
    expect(await tap(socket, id, 3, 1)).toMatchObject({ type: "mash-ack", accepted: 3 });
    await database.db
      .prepare("INSERT INTO page_blocks (streamer_id, user_id) VALUES (?, 'player-1')")
      .bind(streamerId)
      .run();
    try {
      vi.setSystemTime(Date.now() + SIDE_RECHECK_MS);
      expect(await tap(socket, id, 2, 2)).toEqual({ type: "mash-denied", id, reason: "pick" });
      await alarmAfter(MASH_FLUSH_MS);
      // The 3 taps from before the block stay counted; the denied batch is not.
      expect(await rows.storedTaps(id)).toEqual([{ user_id: "player-1", side: 0, taps: 3 }]);
    } finally {
      await database.db.prepare("DELETE FROM page_blocks").run();
    }
  });

  it("keeps taps that could not be written and adds them to the next write", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0, "player-2": 1 });
    const one = await join({ user: "player-1" });
    const two = await join({ key: "b".repeat(64), user: "player-2" });
    await tap(one, id, 3, 1);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let release = (): void => undefined;
    faults.fail(
      /INSERT INTO mash_taps/,
      new Promise<void>((resolve): void => {
        release = resolve;
      }),
    );
    const flushing = alarmAfter(MASH_FLUSH_MS);
    // `vi.waitFor` moves the fake timers. The ticker of the room then starts the query, and not this call.
    await faults.whenHeld();
    expect(faults.held()).toBe(1);
    // Count taps received during the failing write.
    await tap(one, id, 2, 2);
    await tap(two, id, 4, 1);
    release();
    await flushing;
    expect(errors).toHaveBeenCalledWith("mash_flush_failed", { cause: "Error" });
    expect(await rows.storedTaps(id)).toEqual([]);
    faults.heal();
    await alarmAfter(MASH_FLUSH_MS);
    expect(await rows.storedTaps(id)).toEqual([
      { user_id: "player-1", side: 0, taps: 5 },
      { user_id: "player-2", side: 1, taps: 4 },
    ]);
    errors.mockRestore();
  });

  it("goes live at the end of the countdown, in memory and in D1", async (): Promise<void> => {
    const startsAt = Date.now() + 3_000;
    const id = await rows.addBattle({ "player-1": 0 }, { phase: "countdown", startsAt });
    const socket = await join({ user: "player-1" });
    await post("mash", { id });
    await alarmAfter(MASH_TICK_MS);
    expect(lastOf<Tick>(socket, "mash")?.phase).toBe("countdown");
    expect(await rows.battleRow(id)).toMatchObject({ phase: "countdown" });
    vi.setSystemTime(startsAt);
    await fireAlarm();
    expect(lastOf<Tick>(socket, "mash")?.phase).toBe("live");
    expect(await rows.battleRow(id)).toMatchObject({ phase: "live" });
    expect(await tap(socket, id, 1, 1)).toMatchObject({ type: "mash-ack" });
  });

  it("ends a battle on time: last write, the winner, a new revision and a snapshot for everyone", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0, "player-2": 1 });
    const one = await join({ user: "player-1" });
    const two = await join({ key: "b".repeat(64), user: "player-2" });
    await tap(one, id, 3, 1);
    await tap(two, id, 1, 1);
    await alarmAfter(10_000);
    expect(await rows.battleRow(id)).toEqual({ phase: "finished", winner: 0 });
    expect(await rows.storedTaps(id)).toEqual([
      { user_id: "player-1", side: 0, taps: 3 },
      { user_id: "player-2", side: 1, taps: 1 },
    ]);
    expect(lastOf<LiveSnapshot>(two, "snapshot")).toMatchObject({ revision: 1, polls: [{ id, kind: "mash" }] });
    expect(lastOf<LiveSnapshot>(two, "snapshot")?.polls[0].mash).toMatchObject({ phase: "finished", winner: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stores a draw for a tie and for a battle nobody tapped in", async (): Promise<void> => {
    const tie = await rows.addBattle({ "player-1": 0, "player-2": 1 });
    const empty = await rows.addBattle({});
    await tap(await join({ user: "player-1" }), tie, 2, 1);
    await tap(await join({ key: "b".repeat(64), user: "player-2" }), tie, 2, 1);
    await post("mash", { id: empty });
    await alarmAfter(10_000);
    expect(await rows.battleRow(tie)).toEqual({ phase: "finished", winner: -1 });
    expect(await rows.battleRow(empty)).toEqual({ phase: "finished", winner: -1 });
  });

  it("ends a battle on time with nobody watching, after the room woke up", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    await database.db
      .prepare("INSERT INTO mash_taps (entry_id, user_id, side, taps, assisted_taps) VALUES (?, 'player-1', 0, 4, 0)")
      .bind(id)
      .run();
    expect((await post("refresh")).status).toBe(204);
    await fireAlarm();
    // Schedule the finish alarm even without viewers.
    expect(state().storage.alarm).toBe(Date.now() + 10_000);
    await alarmAfter(10_000);
    expect(await rows.battleRow(id)).toEqual({ phase: "finished", winner: 0 });
  });

  it("keeps acknowledged taps through a restart before they reach D1, and counts them for the winner", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0, "player-2": 1 });
    await tap(await join({ user: "player-1" }), id, 5, 1);
    expect(await tap(await join({ key: "b".repeat(64), user: "player-2" }), id, 3, 1)).toMatchObject({ accepted: 3 });
    // Deploy before the first D1 flush; acknowledged taps exist only in room storage.
    expect(await rows.storedTaps(id)).toEqual([]);
    vi.clearAllTimers();
    rooms.restart(streamerId);
    await state().ready;
    await alarmAfter(10_000);
    expect(await rows.battleRow(id)).toEqual({ phase: "finished", winner: 0 });
    expect(await rows.storedTaps(id)).toEqual([
      { user_id: "player-1", side: 0, taps: 5 },
      { user_id: "player-2", side: 1, taps: 3 },
    ]);
    expect(state().storage.sql.exec("SELECT * FROM tap_journal").toArray()).toEqual([]);
  });

  it("recovers pending taps before an idle refresh schedules the next alarm", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    await tap(await join({ user: "player-1" }), id, 5, 1);
    expect(await rows.storedTaps(id)).toEqual([]);
    vi.clearAllTimers();
    rooms.restart(streamerId);
    await state().ready;

    expect((await post("refresh")).status).toBe(204);
    const nextAlarm: number | null = state().storage.alarm;
    expect(nextAlarm).not.toBeNull();
    vi.setSystemTime(nextAlarm!);
    await fireAlarm();
    expect(await rows.battleRow(id)).toEqual({ phase: "finished", winner: 0 });
    expect(await rows.storedTaps(id)).toEqual([{ user_id: "player-1", side: 0, taps: 5 }]);
    expect(state().storage.sql.exec("SELECT * FROM tap_journal").toArray()).toEqual([]);
  });

  it("purges a deleted page's journal on an idle refresh after restart", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    await tap(await join({ user: "player-1" }), id, 5, 1);
    vi.clearAllTimers();
    rooms.restart(streamerId);
    await state().ready;
    // The minimal room schema has no page-deletion cascade.
    await database.db.prepare("DELETE FROM entries WHERE streamer_id = ?").bind(streamerId).run();
    await database.db.prepare("DELETE FROM streamers WHERE id = ?").bind(streamerId).run();

    expect((await post("refresh")).status).toBe(204);
    expect(state().storage.sql.exec("SELECT * FROM tap_journal").toArray()).toEqual([]);
    expect(state().storage.alarm).toBeNull();
  });

  it("drops the journal of a battle deleted while the room was down", async (): Promise<void> => {
    const kept = await rows.addBattle({ "player-1": 0 });
    const deleted = await rows.addBattle({ "player-1": 0 });
    const socket = await join({ user: "player-1" });
    await tap(socket, kept, 2, 1);
    await tap(socket, deleted, 3, 1);
    vi.clearAllTimers();
    rooms.restart(streamerId);
    await state().ready;
    // Delete the battle or account before room recovery.
    await database.db.prepare("DELETE FROM entries WHERE id = ?").bind(deleted).run();
    await alarmAfter(MASH_TICK_MS);
    const journalled = state().storage.sql.exec<{ entry_id: string }>("SELECT DISTINCT entry_id FROM tap_journal");
    expect(journalled.toArray()).toEqual([{ entry_id: kept }]);
  });

  it("writes the same totals again after a restart without counting them twice", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    await tap(await join({ user: "player-1" }), id, 4, 1, true);
    await alarmAfter(MASH_FLUSH_MS);
    const stored = async (): Promise<unknown> =>
      database.db.prepare("SELECT taps, assisted_taps FROM mash_taps WHERE entry_id = ?").bind(id).first();
    expect(await stored()).toEqual({ taps: 4, assisted_taps: 4 });
    vi.clearAllTimers();
    rooms.restart(streamerId);
    await post("mash", { id });
    // Recovery rewrites the same journal totals.
    await alarmAfter(MASH_FLUSH_MS);
    expect(await stored()).toEqual({ taps: 4, assisted_taps: 4 });
  });

  it("stops the ticker when the last viewer leaves and still ends the battle at its alarm", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    const socket = await join({ user: "player-1" });
    await tap(socket, id, 2, 1);
    expect(vi.getTimerCount()).toBe(1);
    socket.close(1000, "Bye");
    await room().webSocketClose(socket as unknown as WebSocket, 1000, "Bye", true);
    // Flush the final taps, then stop the ticker for hibernation.
    await alarmAfter(MASH_FLUSH_MS);
    expect(vi.getTimerCount()).toBe(0);
    expect(await rows.storedTaps(id)).toEqual([{ user_id: "player-1", side: 0, taps: 2 }]);
    await alarmAfter(10_000);
    expect(await rows.battleRow(id)).toEqual({ phase: "finished", winner: 0 });
  });

  it("keeps a battle open while its last taps cannot be written, then stores the right winner", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0, "player-2": 1 });
    const one = await join({ user: "player-1" });
    await tap(await join({ key: "b".repeat(64), user: "player-2" }), id, 1, 1);
    await alarmAfter(MASH_FLUSH_MS);
    await tap(one, id, 3, 1);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    faults.fail(/INSERT INTO mash_taps/);
    await alarmAfter(10_000);
    // Unflushed taps would change the winner; keep the battle open.
    expect(await rows.battleRow(id)).toEqual({ phase: "live", winner: null });
    faults.heal();
    await alarmAfter(MASH_TICK_MS);
    expect(await rows.battleRow(id)).toEqual({ phase: "finished", winner: 0 });
    errors.mockRestore();
  });

  it("tries the end again when storing the winner fails", async (): Promise<void> => {
    const id = await rows.addBattle({});
    await join();
    await post("mash", { id });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    faults.fail(/SET phase='finished'/);
    await alarmAfter(10_000);
    expect(errors).toHaveBeenCalledWith("mash_finish_failed");
    expect(await rows.battleRow(id)).toMatchObject({ phase: "live" });
    faults.heal();
    await fireAlarm();
    expect(await rows.battleRow(id)).toMatchObject({ phase: "finished" });
    errors.mockRestore();
  });

  it("drops a restarted battle with its unwritten taps and refuses new ones", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    const socket = await join({ user: "player-1" });
    await tap(socket, id, 2, 1);
    await database.db
      .prepare("UPDATE entry_mash SET phase = 'setup', starts_at = NULL, ends_at = NULL WHERE entry_id = ?")
      .bind(id)
      .run();
    expect((await post("mash", { id })).status).toBe(204);
    expect(await tap(socket, id, 2, 2)).toMatchObject({ reason: "closed" });
    await alarmAfter(MASH_FLUSH_MS);
    expect(await rows.storedTaps(id)).toEqual([]);
  });

  it("starts a restarted run from the taps D1 holds for it", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    const socket = await join({ user: "player-1" });
    await tap(socket, id, 2, 1);
    const next = Date.now() + 5_000;
    await database.db
      .prepare("UPDATE entry_mash SET phase = 'countdown', starts_at = ?, ends_at = ? WHERE entry_id = ?")
      .bind(next, next + 10_000, id)
      .run();
    await post("mash", { id });
    vi.setSystemTime(next);
    expect(await tap(socket, id, 1, 2)).toMatchObject({ type: "mash-ack", mine: 1 });
  });

  it("never lets the end of an old run touch the restarted battle", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 }, { endsAt: Date.now() + 2_500 });
    const socket = await join({ user: "player-1" });
    await tap(socket, id, 2, 1);
    await post("mash", { id });
    // Restart the battle while the room retains the old run and pending taps.
    const next = Date.now() + MINUTE;
    await database.db.batch([
      database.db.prepare("DELETE FROM mash_taps WHERE entry_id = ?").bind(id),
      database.db
        .prepare(
          "UPDATE entry_mash SET phase = 'countdown', starts_at = ?, ends_at = ?, winner = NULL WHERE entry_id = ?",
        )
        .bind(next, next + 10_000, id),
    ]);
    const snapshots = socket.ofType("snapshot").length;
    // Ticker-only execution cannot reload D1 before the old run ends.
    vi.setSystemTime(Date.now() + 2_500);
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(socket.ofType("snapshot").length).toBeGreaterThan(snapshots));
    expect(await rows.battleRow(id)).toEqual({ phase: "countdown", winner: null });
    expect(await rows.storedTaps(id)).toEqual([]);
  });

  it("keeps the alarm after the last socket closes while a battle runs", async (): Promise<void> => {
    const id = await rows.addBattle({ "player-1": 0 });
    const socket = await join({ user: "player-1" });
    await tap(socket, id, 1, 1);
    socket.close(1000, "Gone");
    await room().webSocketClose(socket as unknown as WebSocket, 1000, "Gone", true);
    expect(state().storage.alarm).not.toBeNull();
  });
});
