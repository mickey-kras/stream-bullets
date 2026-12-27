import { createContext } from "react-router";
import type { Locale } from "./i18n";

export interface AppEnv {
  DB: D1Database;
  IMAGES: R2Bucket;
  // Production only: resizes the YouTube thumbnails of the schedule (app/server/stream-images.server.ts).
  IMAGE_TRANSFORM?: ImagesBinding;
  POLL_ROOMS: DurableObjectNamespace;
  /** One ChannelIngest object per page: the connected channels' activity feed (docs/channel-connections.md). */
  CHANNEL_INGEST: DurableObjectNamespace;
  REQUEST_LIMITER: RateLimit;
  /** Workers AI. Without it, comments have no translation. */
  AI?: Ai;
  APP_ORIGIN: string;
  APP_ENV?: string;
  DEPLOYED_COMMIT?: string;
  TEST_ACCESS_SECRET?: string;
  TEST_DATABASE_ID?: string;
  // Public legal fields as runtime JSON. Store in a Worker secret.
  LEGAL_DETAILS?: string;
  BETTER_AUTH_SECRET: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  TWITCH_CLIENT_ID?: string;
  TWITCH_CLIENT_SECRET?: string;
  TIKTOK_CLIENT_KEY?: string;
  TIKTOK_CLIENT_SECRET?: string;
  INSTAGRAM_CLIENT_ID?: string;
  INSTAGRAM_CLIENT_SECRET?: string;
  KICK_CLIENT_ID?: string;
  KICK_CLIENT_SECRET?: string;
  /** The Meta app of the Instagram connection, and its Facebook Login for Business configuration (docs/channel-connections.md#instagram-connection). */
  META_APP_ID?: string;
  META_APP_SECRET?: string;
  META_LOGIN_CONFIG_ID?: string;
  /** `on` offers the Instagram connection to every page. Without it only administrators see it. */
  INSTAGRAM?: string;
  /** Twitch EventSub webhook secret, 32 to 100 ASCII characters. Without it Twitch channels cannot connect. */
  TWITCH_EVENTSUB_SECRET?: string;
  /** AES-256 keys for stored channel tokens: `id:base64[,id:base64...]`, the first encrypts. See docs/channel-connections.md. */
  CHANNEL_TOKEN_KEYS?: string;
  /** `1` turns channel ingestion off: webhooks are dropped, polls stop, and nobody can connect or listen. */
  CHANNELS_OFF?: string;
  /** `on` serves the MCP endpoint, its OAuth metadata, and the consent page (docs/assistant-integration.md). */
  ASSISTANTS?: string;
  /** `owner/name` of the public GitHub repository for issues that an assistant creates (docs/assistant-setup.md). */
  ISSUE_REPOSITORY?: string;
  ADMIN_EMAILS?: string;
  // Admin step-up: `off`, `report`, or `enforce` (default; the test environment reports when unset). See README.
  ADMIN_STEP_UP?: string;
  // Secret for daily visitor hashes. Required to enable the AI counter.
  AI_INTEREST_SALT?: string;
  // Owner notices and the email digest require this send_email binding and NOTIFY_FROM.
  NOTIFY_EMAIL?: SendEmail;
  // Sender domain must use Cloudflare Email Routing.
  NOTIFY_FROM?: string;
  /** Browser push keys (VAPID, RFC 8292): the P-256 public key, uncompressed, and its private key, both in unpadded
   * base64url. Without both the server sends no browser push. See docs/api.md#browser-push. */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  // Heartbeat URL called after successful cron runs.
  CRON_HEARTBEAT_URL?: string;
}

export interface AppContext {
  env: AppEnv;
  nonce: string;
  responseHeaders: Headers;
  // Root loader locale for entry.server.tsx.
  locale?: Locale;
  requestId?: string;
}

export const appContext = createContext<AppContext>();
