import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { vi } from "vitest";

// In-process Workers stub for V8 coverage. Memory holds sockets, alarms, and storage; D1 uses real Miniflare.

// Keep waitUntil separate from the aliased workers stub to avoid a self-import in mocked tests.
export function waitUntil(promise: Promise<unknown>): void {
  void promise;
}

export class DurableObject<Env = unknown> {
  protected readonly ctx: DurableObjectState;
  protected readonly env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}

const OPEN = 1;
const CLOSED = 3;

// Room-side socket; sent contains viewer-bound messages.
export class FakeSocket {
  readyState: number = OPEN;
  readonly sent: string[] = [];
  closeCode: number | null = null;
  closeReason = "";
  // Simulate a network-dropped socket.
  failSends = false;
  private attachment: unknown;

  send(message: string): void {
    if (this.failSends) throw new Error("Network connection lost");
    this.sent.push(message);
  }

  // The Worker accepts a socket that it closes itself.
  accept(): void {
    this.readyState = OPEN;
  }

  close(code: number = 1005, reason: string = ""): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this.closeCode = code;
    this.closeReason = reason;
  }

  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return structuredClone(this.attachment);
  }

  messages<T = Record<string, unknown>>(): T[] {
    return this.sent.map((message: string): T => JSON.parse(message) as T);
  }

  ofType<T = Record<string, unknown>>(type: string): T[] {
    return this.messages<{ type: string }>().filter((message) => message.type === type) as T[];
  }

  get open(): boolean {
    return this.readyState === OPEN;
  }
}

class FakeSocketPair {
  0: FakeSocket;
  1: FakeSocket;

  constructor() {
    this[0] = new FakeSocket();
    this[1] = new FakeSocket();
    peers.set(this[0], this[1]);
  }
}

const peers = new WeakMap<FakeSocket, FakeSocket>();

export function serverSocketOf(client: unknown): FakeSocket {
  const server = peers.get(client as FakeSocket);
  if (!server) throw new Error("Not a client socket of this runtime");
  return server;
}

class FakeResponsePair {
  constructor(
    readonly request: string,
    readonly response: string,
  ) {}
}

// Node rejects status 101; Workers upgrades need it and a client socket.
class UpgradeResponse extends Response {
  readonly webSocket: WebSocket | null;

  constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: WebSocket | null }) {
    const upgrade = init?.status === 101;
    super(body, upgrade ? { ...init, status: 200 } : init);
    this.webSocket = init?.webSocket ?? null;
    if (upgrade) Object.defineProperty(this, "status", { value: 101 });
  }
}

// Install runtime globals; undo with vi.unstubAllGlobals().
export function installWorkersRuntime(): void {
  vi.stubGlobal("WebSocketPair", FakeSocketPair);
  vi.stubGlobal("WebSocketRequestResponsePair", FakeResponsePair);
  vi.stubGlobal("Response", UpgradeResponse);
}

// In-memory SQLite implementation of bound exec and toArray().
class RoomSql {
  readonly db = new DatabaseSync(":memory:");

  exec<T>(query: string, ...bindings: SQLInputValue[]): { toArray: () => T[] } {
    const rows = this.db.prepare(query).all(...bindings) as T[];
    return { toArray: (): T[] => rows };
  }
}

class RoomStorage {
  readonly values = new Map<string, unknown>();
  readonly sql = new RoomSql();
  alarm: number | null = null;

  // As in the runtime: one key gives its value, and a list of keys gives a map of the keys that have a value.
  get<T>(key: string): Promise<T | undefined>;
  get<T>(keys: string[]): Promise<Map<string, T>>;
  get<T>(key: string | string[]): Promise<T | undefined | Map<string, T>> {
    if (typeof key === "string") return Promise.resolve(this.values.get(key) as T | undefined);
    const found = new Map<string, T>();
    for (const name of key) if (this.values.has(name)) found.set(name, this.values.get(name) as T);
    return Promise.resolve(found);
  }

  // One key and its value, or an object of keys and values.
  put(key: string, value: unknown): Promise<void>;
  put(entries: Record<string, unknown>): Promise<void>;
  put(key: string | Record<string, unknown>, value?: unknown): Promise<void> {
    if (typeof key === "string") this.values.set(key, value);
    else for (const [name, item] of Object.entries(key)) this.values.set(name, item);
    return Promise.resolve();
  }

  // One key gives whether it had a value. A list of keys gives how many had one.
  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  delete(key: string | string[]): Promise<boolean | number> {
    if (typeof key === "string") return Promise.resolve(this.values.delete(key));
    return Promise.resolve(key.filter((name: string): boolean => this.values.delete(name)).length);
  }

  /** Deletes every key and every SQL table, as the runtime's deleteAll does. Like the runtime, it keeps the alarm. */
  deleteAll(): Promise<void> {
    return new Promise((resolve): void => {
      this.values.clear();
      const tables = this.sql.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all();
      for (const { name } of tables as { name: string }[]) this.sql.db.exec(`DROP TABLE "${name}"`);
      resolve();
    });
  }

  getAlarm(): Promise<number | null> {
    return Promise.resolve(this.alarm);
  }

  setAlarm(time: number | Date): Promise<void> {
    this.alarm = typeof time === "number" ? time : time.getTime();
    return Promise.resolve();
  }

  deleteAlarm(): Promise<void> {
    this.alarm = null;
    return Promise.resolve();
  }
}

export class RoomState {
  readonly storage = new RoomStorage();
  readonly accepted: { socket: FakeSocket; tags: string[] }[] = [];
  // Last automatic pong per socket.
  readonly pings = new Map<FakeSocket, Date>();
  autoResponse: FakeResponsePair | null = null;
  ready: Promise<unknown> = Promise.resolve();

  constructor(readonly id: { toString: () => string }) {}

  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    const result = callback();
    this.ready = result;
    return result;
  }

  setWebSocketAutoResponse(pair: FakeResponsePair): void {
    this.autoResponse = pair;
  }

  // Work that the room starts without waiting for it. Tests wait with `drain`.
  readonly background: Promise<unknown>[] = [];

  waitUntil(promise: Promise<unknown>): void {
    this.background.push(promise);
  }

  /** Waits for the background work, also for work that background work starts while the room waits. */
  async drain(): Promise<void> {
    while (this.background.length > 0) await Promise.all(this.background.splice(0));
  }

  acceptWebSocket(socket: FakeSocket, tags: string[] = []): void {
    this.accepted.push({ socket, tags });
  }

  getWebSockets(tag?: string): FakeSocket[] {
    return this.accepted.filter((entry) => tag === undefined || entry.tags.includes(tag)).map((entry) => entry.socket);
  }

  getWebSocketAutoResponseTimestamp(socket: FakeSocket): Date | null {
    return this.pings.get(socket) ?? null;
  }

  tagsOf(socket: FakeSocket): string[] {
    return this.accepted.find((entry) => entry.socket === socket)?.tags ?? [];
  }

  // The runtime name of `tagsOf`: the room reads the tags of a socket with it.
  getTags(socket: FakeSocket): string[] {
    return this.tagsOf(socket);
  }

  // Simulate a runtime pong without waking the room.
  ping(socket: FakeSocket, at: number = Date.now()): void {
    if (this.autoResponse?.request !== "ping") throw new Error("The room set no ping auto-response");
    this.pings.set(socket, new Date(at));
  }
}

interface RoomLike {
  fetch(request: Request): Promise<Response>;
}

// One in-process room per namespace name.
export class RoomNamespace<Room extends RoomLike> {
  private readonly rooms = new Map<string, { state: RoomState; room: Room }>();

  constructor(private readonly create: (state: RoomState) => Room) {}

  idFromName(name: string): { name: string; toString: () => string } {
    return { name, toString: (): string => `room:${name}` };
  }

  get(id: { name: string }): { fetch: (input: string, init?: RequestInit) => Promise<Response> } {
    return {
      fetch: async (input: string, init?: RequestInit): Promise<Response> => {
        const { state, room } = this.entry(id.name);
        await state.ready;
        return room.fetch(new Request(input, init));
      },
    };
  }

  // Restart on existing storage; discard memory, sockets, and ticker.
  restart(name: string): void {
    const entry = this.rooms.get(name);
    if (!entry) throw new Error(`No room ${name}`);
    for (const { socket } of entry.state.accepted) socket.close(1012, "Restart");
    this.rooms.set(name, { state: entry.state, room: this.create(entry.state) });
  }

  entry(name: string): { state: RoomState; room: Room } {
    let entry = this.rooms.get(name);
    if (!entry) {
      const state = new RoomState(this.idFromName(name));
      entry = { state, room: this.create(state) };
      this.rooms.set(name, entry);
    }
    return entry;
  }
}

// Minimal schema for room reads. A poll row without an author reads as a poll of the page owner.
export const LIVE_SCHEMA = `
  CREATE TABLE streamers (id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', owner_id TEXT NOT NULL DEFAULT 'owner');
  CREATE TABLE user (id TEXT PRIMARY KEY);
  CREATE TABLE entry_mash (entry_id TEXT PRIMARY KEY, duration_s INTEGER NOT NULL, phase TEXT NOT NULL DEFAULT 'setup', starts_at INTEGER, ends_at INTEGER, winner INTEGER);
  CREATE TABLE mash_taps (entry_id TEXT NOT NULL, user_id TEXT NOT NULL, side INTEGER NOT NULL, taps INTEGER NOT NULL DEFAULT 0, assisted_taps INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(entry_id, user_id));
  CREATE TABLE overlay_state (streamer_id TEXT PRIMARY KEY, air TEXT NOT NULL, preview TEXT NOT NULL, position TEXT NOT NULL, size TEXT NOT NULL, instant INTEGER NOT NULL, show_results INTEGER NOT NULL, message TEXT NOT NULL, message_style TEXT NOT NULL, revision INTEGER NOT NULL, layers TEXT NOT NULL DEFAULT '{}', chat_test_until INTEGER NOT NULL DEFAULT 0, message_hide_s INTEGER NOT NULL DEFAULT 0, message_until INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE entries (id TEXT PRIMARY KEY, streamer_id TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, options TEXT NOT NULL, binary_labels TEXT, ends_at INTEGER, revealed INTEGER NOT NULL, created_at INTEGER NOT NULL, author_id TEXT NOT NULL DEFAULT 'owner', status TEXT);
  CREATE TABLE entry_votes (entry_id TEXT NOT NULL, user_id TEXT NOT NULL, choice INTEGER NOT NULL, PRIMARY KEY(entry_id, user_id));
  CREATE TABLE page_blocks (streamer_id TEXT NOT NULL, user_id TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(streamer_id, user_id));
  CREATE TABLE account_restrictions (user_id TEXT PRIMARY KEY);
  CREATE TABLE entry_vote_counts (entry_id TEXT NOT NULL, choice INTEGER NOT NULL, votes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(entry_id, choice));
  CREATE TRIGGER entry_votes_count_insert AFTER INSERT ON entry_votes BEGIN INSERT INTO entry_vote_counts SELECT NEW.entry_id, NEW.choice, 0 WHERE NOT EXISTS (SELECT 1 FROM entry_vote_counts WHERE entry_id = NEW.entry_id AND choice = NEW.choice); UPDATE entry_vote_counts SET votes = votes + 1 WHERE entry_id = NEW.entry_id AND choice = NEW.choice; END;
  CREATE TRIGGER entry_votes_count_update AFTER UPDATE OF choice ON entry_votes WHEN OLD.choice != NEW.choice BEGIN UPDATE entry_vote_counts SET votes = votes - 1 WHERE entry_id = OLD.entry_id AND choice = OLD.choice; INSERT INTO entry_vote_counts SELECT NEW.entry_id, NEW.choice, 0 WHERE NOT EXISTS (SELECT 1 FROM entry_vote_counts WHERE entry_id = NEW.entry_id AND choice = NEW.choice); UPDATE entry_vote_counts SET votes = votes + 1 WHERE entry_id = NEW.entry_id AND choice = NEW.choice; END;
  CREATE TRIGGER entry_votes_count_delete AFTER DELETE ON entry_votes BEGIN UPDATE entry_vote_counts SET votes = votes - 1 WHERE entry_id = OLD.entry_id AND choice = OLD.choice; END;
  CREATE INDEX entries_streamer ON entries(streamer_id, created_at, id);
`;

export function liveRows(db: () => D1Database, streamerId: () => string) {
  async function addPoll(
    kind: "choice" | "binary" = "choice",
    endsAt: number | null = null,
    createdAt: number = Date.now(),
  ): Promise<string> {
    const id = crypto.randomUUID();
    await db()
      .prepare(
        "INSERT INTO entries (id, streamer_id, title, kind, options, ends_at, revealed, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
      )
      .bind(
        id,
        streamerId(),
        "Which one?",
        kind,
        JSON.stringify(kind === "binary" ? ["Yes", "No"] : ["First", "Second"]),
        endsAt,
        createdAt,
      )
      .run();
    return id;
  }

  async function addBattle(
    picks: Record<string, number>,
    times: { phase?: "countdown" | "live"; startsAt?: number; endsAt?: number } = {},
  ): Promise<string> {
    const id = await addPoll();
    const startsAt = times.startsAt ?? Date.now();
    const statements = [
      db()
        .prepare("INSERT INTO entry_mash (entry_id, duration_s, phase, starts_at, ends_at) VALUES (?, 10, ?, ?, ?)")
        .bind(id, times.phase ?? "live", startsAt, times.endsAt ?? startsAt + 10_000),
    ];
    for (const [user, side] of Object.entries(picks)) {
      statements.push(db().prepare("INSERT OR IGNORE INTO user (id) VALUES (?)").bind(user));
      statements.push(
        db().prepare("INSERT INTO entry_votes (entry_id, user_id, choice) VALUES (?, ?, ?)").bind(id, user, side),
      );
    }
    await db().batch(statements);
    return id;
  }

  async function vote(id: string, choice: number): Promise<void> {
    await db().batch([
      db()
        .prepare("INSERT INTO entry_votes (entry_id, user_id, choice) VALUES (?, ?, ?)")
        .bind(id, crypto.randomUUID(), choice),
      db().prepare("UPDATE streamers SET revision = revision + 1 WHERE id = ?").bind(streamerId()),
    ]);
  }

  function battleRow(id: string): Promise<{ phase: string; winner: number | null } | null> {
    return db()
      .prepare("SELECT phase, winner FROM entry_mash WHERE entry_id = ?")
      .bind(id)
      .first<{ phase: string; winner: number | null }>();
  }

  async function storedTaps(id: string): Promise<unknown[]> {
    const rows = await db()
      .prepare("SELECT user_id, side, taps FROM mash_taps WHERE entry_id = ? ORDER BY user_id")
      .bind(id)
      .all();
    return rows.results;
  }

  return { addPoll, addBattle, vote, battleRow, storedTaps };
}

// Real D1 with injected failures for queries and batches matching a pattern.
export function faultyDatabase(real: D1Database): {
  db: D1Database;
  fail: (pattern: RegExp, until?: Promise<unknown>) => void;
  heal: () => void;
  // Queries paused until their failure releases `until`.
  held: () => number;
  // Resolves when a query is paused. It does not move the fake timers, so a ticker of the room does not start.
  whenHeld: () => Promise<void>;
} {
  const faults: { pattern: RegExp; until?: Promise<unknown> }[] = [];
  let held = 0;
  let waiting: (() => void)[] = [];
  const sqlOf = new WeakMap<object, string>();
  const realOf = new WeakMap<object, D1PreparedStatement>();
  const check = async (sql: string[]): Promise<void> => {
    const fault = faults.find(({ pattern }) => sql.some((text: string): boolean => pattern.test(text)));
    if (!fault) return;
    held += 1;
    for (const resolve of waiting) resolve();
    waiting = [];
    await fault.until;
    held -= 1;
    throw new Error("D1_ERROR: injected failure");
  };
  const wrap = (sql: string, statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = {
      bind: (...values: unknown[]): D1PreparedStatement => wrap(sql, statement.bind(...values)),
      first: async <T>(column?: string): Promise<T | null> => {
        await check([sql]);
        return column === undefined ? statement.first<T>() : statement.first<T>(column);
      },
      all: async <T>(): Promise<D1Result<T>> => {
        await check([sql]);
        return statement.all<T>();
      },
      run: async <T>(): Promise<D1Result<T>> => {
        await check([sql]);
        return statement.run<T>();
      },
    };
    sqlOf.set(wrapped, sql);
    realOf.set(wrapped, statement);
    return wrapped as unknown as D1PreparedStatement;
  };
  const db = {
    prepare: (sql: string): D1PreparedStatement => wrap(sql, real.prepare(sql)),
    batch: async <T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
      await check(statements.map((statement): string => sqlOf.get(statement) ?? ""));
      return real.batch<T>(statements.map((statement): D1PreparedStatement => realOf.get(statement) ?? statement));
    },
  };
  return {
    db: db as unknown as D1Database,
    fail: (pattern: RegExp, until?: Promise<unknown>): void => {
      faults.push({ pattern, until });
    },
    heal: (): void => {
      faults.length = 0;
    },
    held: (): number => held,
    whenHeld: (): Promise<void> =>
      held > 0 ? Promise.resolve() : new Promise<void>((resolve): void => void waiting.push(resolve)),
  };
}
