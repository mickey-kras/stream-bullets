import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { AVATAR_PRESET_COUNT, LOCALES, sqlList } from "./enums";

export const user = sqliteTable(
  "user",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
    emailLinkVerified: integer("email_link_verified", { mode: "boolean" }).notNull().default(false),
    image: text("image"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    // Only app endpoints write these fields (`input: false`). Null uses the default preset without backfill.
    avatarPreset: integer("avatar_preset"),
    locale: text("locale", { enum: LOCALES }),
    displayPrefs: text("display_prefs"),
    // JSON array of locales whose content this account reads: it shows in its original text. Null: none.
    keepOriginal: text("keep_original"),
    // Server-only milestones; aggregate conversion counts never contain account IDs.
    firstVoteCounted: integer("first_vote_counted", { mode: "boolean" }).notNull().default(false),
    firstTopicCounted: integer("first_topic_counted", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    uniqueIndex("user_normalized_email_idx").on(sql`lower(trim(${table.email}))`),
    check(
      "user_avatar_preset_check",
      sql`${table.avatarPreset} IS NULL OR ${table.avatarPreset} BETWEEN 0 AND ${sql.raw(String(AVATAR_PRESET_COUNT - 1))}`,
    ),
    check("user_locale_check", sql`${table.locale} IS NULL OR ${table.locale} IN (${sql.raw(sqlList(LOCALES))})`),
    check(
      "user_display_prefs_check",
      sql`${table.displayPrefs} IS NULL OR (json_valid(${table.displayPrefs}) AND length(${table.displayPrefs}) <= 1024)`,
    ),
  ],
);

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Last security-key step-up in this session. Per session, never per user.
    adminVerifiedAt: integer("admin_verified_at", { mode: "timestamp_ms" }),
  },
  (table) => [index("session_user_idx").on(table.userId), index("session_expiry_idx").on(table.expiresAt)],
);

// WebAuthn credentials, in the shape of Better Auth's passkey plugin (admin security keys).
export const passkey = sqliteTable(
  "passkey",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    publicKey: text("public_key").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    credentialID: text("credential_id").notNull(),
    counter: integer("counter").notNull(),
    deviceType: text("device_type").notNull(),
    backedUp: integer("backed_up", { mode: "boolean" }).notNull(),
    transports: text("transports"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }),
    aaguid: text("aaguid"),
  },
  (table) => [index("passkey_user_idx").on(table.userId), uniqueIndex("passkey_credential_idx").on(table.credentialID)],
);

export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
    scope: text("scope"),
    password: text("password"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("account_user_idx").on(table.userId),
    uniqueIndex("account_provider_identity_idx").on(table.providerId, table.accountId),
  ],
);

export const verification = sqliteTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    index("verification_identifier_idx").on(table.identifier),
    index("verification_expiry_idx").on(table.expiresAt),
  ],
);

export const rateLimit = sqliteTable(
  "rate_limit",
  {
    id: text("id").primaryKey(),
    key: text("key").notNull().unique(),
    count: integer("count").notNull(),
    lastRequest: integer("last_request").notNull(),
  },
  (table) => [index("rate_limit_expiry_idx").on(table.lastRequest)],
);

export const signupAcceptance = sqliteTable("signup_acceptance", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  acceptedAt: integer("accepted_at", { mode: "timestamp_ms" }).notNull(),
  minimumAge: integer("minimum_age").notNull(),
  termsVersion: text("terms_version").notNull(),
  privacyVersion: text("privacy_version").notNull(),
});

// The OAuth tables of the assistant integration. The re-export comes last: those tables reference `user` and
// `session` above.
export * from "./oauth-schema";
