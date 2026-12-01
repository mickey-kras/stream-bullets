import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { TIP_ENTRY_KINDS, TIP_SERVICES } from "./enums";
import { enumCheck, streamers } from "./schema";

/**
 * The connection of a page to a tip service (docs/tip-services.md). The webhook URL has a random key of 32 bytes.
 * The table keeps the SHA-256 hash of the key, never the key. The secret of the service (the Ko-fi verification
 * token, or the Buy Me a Coffee signing secret) is encrypted with CHANNEL_TOKEN_KEYS
 * (app/server/channel-tokens.server.ts). It is null until the owner saves it.
 */
export const tipConnections = sqliteTable(
  "tip_connections",
  {
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    service: text("service", { enum: TIP_SERVICES }).notNull(),
    keyHash: text("key_hash").notNull(),
    secretSealed: text("secret_sealed"),
    secretKeyId: text("secret_key_id"),
    createdAt: integer("created_at").notNull(),
    /** When the key or the secret last changed. */
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.streamerId, table.service] }),
    uniqueIndex("tip_connections_key_idx").on(table.keyHash),
    enumCheck("tip_connections_service_check", table.service, TIP_SERVICES),
    check("tip_connections_key_check", sql`length(${table.keyHash}) = 64`),
    check(
      "tip_connections_secret_check",
      sql`(${table.secretSealed} IS NULL) = (${table.secretKeyId} IS NULL) AND length(${table.secretSealed}) <= 1000`,
    ),
  ],
);

/**
 * The tip ledger (docs/tip-services.md). One entry for each tip and each refund that a service reported. The key is
 * the page, the service, the ID of the payment at the service, and the kind: a second delivery makes no second
 * entry. The amount and the fee are integers in micros of the currency: 1 000 000 is one unit. `delivered_at` is
 * set when the ingest object of the page accepted the support event of a tip. A refund makes no event.
 */
export const tipLedger = sqliteTable(
  "tip_ledger",
  {
    streamerId: text("streamer_id")
      .notNull()
      .references(() => streamers.id, { onDelete: "cascade" }),
    service: text("service", { enum: TIP_SERVICES }).notNull(),
    externalId: text("external_id").notNull(),
    kind: text("kind", { enum: TIP_ENTRY_KINDS }).notNull(),
    amount: integer("amount").notNull(),
    currency: text("currency").notNull(),
    /** The fee that the service reported (Buy Me a Coffee only), or null. */
    fee: integer("fee"),
    /** Null when the supporter asked for privacy, or the service sent no name. */
    supporterName: text("supporter_name"),
    /** Null when the supporter asked for privacy, or the service sent no message. The cleanup removes it later. */
    message: text("message"),
    occurredAt: integer("occurred_at").notNull(),
    createdAt: integer("created_at").notNull(),
    deliveredAt: integer("delivered_at"),
    /** When the last send of the event failed, or null. The scheduled repair tries the oldest failure last. */
    attemptedAt: integer("attempted_at"),
  },
  (table) => [
    primaryKey({ columns: [table.streamerId, table.service, table.externalId, table.kind] }),
    // The scheduled repair reads the tips without `delivered_at`.
    index("tip_ledger_undelivered_idx")
      .on(table.createdAt)
      .where(sql`${table.deliveredAt} IS NULL AND ${table.kind} = 'tip'`),
    // A stream report reads the tips of its time (docs/stream-reports.md#direct-tips).
    index("tip_ledger_tips_idx").on(table.streamerId, table.occurredAt).where(sql`${table.kind} = 'tip'`),
    // The cleanup reads the old messages.
    index("tip_ledger_message_idx").on(table.createdAt).where(sql`${table.message} IS NOT NULL`),
    enumCheck("tip_ledger_service_check", table.service, TIP_SERVICES),
    enumCheck("tip_ledger_kind_check", table.kind, TIP_ENTRY_KINDS),
    check("tip_ledger_external_check", sql`length(${table.externalId}) BETWEEN 1 AND 64`),
    check("tip_ledger_amount_check", sql`${table.amount} > 0`),
    check("tip_ledger_currency_check", sql`${table.currency} GLOB '[A-Z][A-Z][A-Z]'`),
    check("tip_ledger_fee_check", sql`${table.fee} IS NULL OR ${table.fee} >= 0`),
    check(
      "tip_ledger_name_check",
      sql`${table.supporterName} IS NULL OR length(${table.supporterName}) BETWEEN 1 AND 100`,
    ),
    check("tip_ledger_message_check", sql`${table.message} IS NULL OR length(${table.message}) BETWEEN 1 AND 500`),
  ],
);
