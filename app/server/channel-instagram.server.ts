import { z } from "zod";
import type { AppEnv } from "../env";
import { type ChannelIdentity, ProviderError, ReauthRequired } from "./channel-providers.server";
import type { ChannelTokens } from "./channel-tokens.server";
import { EXTERNAL_TIMEOUT_MS, HttpError } from "./http.server";

/**
 * The Instagram connection (docs/channel-connections.md#instagram-connection): Facebook Login for Business with a configuration
 * of the Meta app, and the Instagram Graph API of a professional account linked to a Facebook Page. Error messages
 * and logs never include Meta bodies: they can quote tokens or codes.
 */

const GRAPH = "https://graph.facebook.com/v27.0";
const DIALOG = "https://www.facebook.com/v27.0/dialog/oauth";
/** Meta documents about 60 days for a long-lived user token when the exchange does not say. */
const LONG_LIVED_MS = 60 * 24 * 60 * 60_000;
/** The Graph API error codes of an invalid or expired token, and of a rate limit. */
const TOKEN_ERRORS: ReadonlySet<number> = new Set<number>([102, 190]);
const RATE_ERRORS: ReadonlySet<number> = new Set<number>([4, 17, 32, 613]);

/** The permissions that the configuration of the Meta app gives. Each connect checks them. */
export const INSTAGRAM_SCOPES: readonly string[] = [
  "instagram_basic",
  "instagram_manage_comments",
  "pages_show_list",
  "pages_read_engagement",
];

interface MetaClient {
  id: string;
  secret: string;
  configId: string;
}

export function metaClient(env: AppEnv): MetaClient {
  const id = env.META_APP_ID ?? "";
  const secret = env.META_APP_SECRET ?? "";
  const configId = env.META_LOGIN_CONFIG_ID ?? "";
  if (!/^\d{1,32}$/.test(id) || !secret || !/^\d{1,32}$/.test(configId))
    throw new HttpError(503, "This platform is not configured.", "platform_unavailable");
  return { id, secret, configId };
}

/** The login dialog. The configuration names the permissions, so the URL has no `scope`. */
export function instagramAuthorizationUrl(env: AppEnv, input: { state: string; redirectUri: string }): string {
  const client = metaClient(env);
  const url = new URL(DIALOG);
  url.search = new URLSearchParams({
    client_id: client.id,
    redirect_uri: input.redirectUri,
    response_type: "code",
    config_id: client.configId,
    state: input.state,
  }).toString();
  return url.toString();
}

const graphErrorSchema = z.object({ error: z.object({ code: z.number().int() }) });

async function graphGet(path: string, params: Record<string, string>): Promise<unknown> {
  const url = new URL(`${GRAPH}${path}`);
  url.search = new URLSearchParams(params).toString();
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
  });
  const body: unknown = await response.json().catch((): null => null);
  if (response.ok) return body;
  const parsed = graphErrorSchema.safeParse(body);
  const code: number | null = parsed.success ? parsed.data.error.code : null;
  if (response.status === 401 || (code !== null && TOKEN_ERRORS.has(code))) throw new ReauthRequired();
  if (code !== null && RATE_ERRORS.has(code)) throw new ProviderError(429, "rate_limited");
  throw new ProviderError(response.status);
}

const tokenSchema = z.object({
  access_token: z.string().min(1).max(4096),
  expires_in: z.number().int().positive().optional(),
});

const permissionsSchema = z.object({
  data: z.array(z.object({ permission: z.string().max(100), status: z.string().max(20) })).max(200),
});

/**
 * Exchanges the code for a short-lived user token, then for a long-lived one. Meta gives no refresh token: the
 * owner connects again when it expires. The granted permissions come from `/me/permissions`.
 */
export async function instagramExchange(
  env: AppEnv,
  input: { code: string; redirectUri: string },
  now: number,
): Promise<ChannelTokens & { scopes: string[] }> {
  const client = metaClient(env);
  let short: z.infer<typeof tokenSchema>;
  try {
    short = tokenSchema.parse(
      await graphGet("/oauth/access_token", {
        client_id: client.id,
        client_secret: client.secret,
        redirect_uri: input.redirectUri,
        code: input.code,
      }),
    );
  } catch (error: unknown) {
    // Meta answers 400 for a used, expired or forged code.
    if (error instanceof ProviderError && error.status === 400) throw new ReauthRequired();
    throw error;
  }
  const long = tokenSchema.parse(
    await graphGet("/oauth/access_token", {
      grant_type: "fb_exchange_token",
      client_id: client.id,
      client_secret: client.secret,
      fb_exchange_token: short.access_token,
    }),
  );
  const permissions = permissionsSchema.parse(await graphGet("/me/permissions", { access_token: long.access_token }));
  return {
    accessToken: long.access_token,
    refreshToken: null,
    expiresAt: now + (long.expires_in === undefined ? LONG_LIVED_MS : long.expires_in * 1000),
    scopes: permissions.data.filter((item) => item.status === "granted").map((item) => item.permission),
  };
}

const accountsSchema = z.object({
  data: z
    .array(
      z.object({
        instagram_business_account: z
          .object({ id: z.string().regex(/^\d{1,64}$/), username: z.string().trim().min(1).max(100) })
          .optional(),
      }),
    )
    .max(100),
});

const metaUserSchema = z.object({ id: z.string().regex(/^\d{1,64}$/) });

/**
 * The Instagram professional account that the login gave: the first Page with a linked account. Its id is the
 * stable Instagram user id. A login without such an account cannot connect. `grantId` is the Meta user who granted
 * the token: one revoke ends every token of that user for the app.
 */
export async function instagramIdentity(accessToken: string): Promise<ChannelIdentity> {
  const body = accountsSchema.parse(
    await graphGet("/me/accounts", {
      fields: "instagram_business_account{id,username}",
      limit: "100",
      access_token: accessToken,
    }),
  );
  const account = body.data.find((page) => page.instagram_business_account)?.instagram_business_account;
  if (!account) throw new ProviderError(404, "no_instagram_account");
  const user = metaUserSchema.parse(await graphGet("/me", { fields: "id", access_token: accessToken }));
  return { externalId: account.id, displayName: account.username, grantId: user.id };
}

/** Removes the app's permissions of the Meta user: Meta ends every token of this app for that user. */
export async function instagramRevoke(accessToken: string): Promise<Response> {
  return fetch(`${GRAPH}/me/permissions?${new URLSearchParams({ access_token: accessToken })}`, {
    method: "DELETE",
    signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
  });
}

const commentSchema = z.object({
  id: z.string().regex(/^\d{1,64}$/),
  text: z.string().max(10_000).default(""),
  timestamp: z.string().max(40).optional(),
  from: z.object({ id: z.string().regex(/^\d{1,64}$/), username: z.string().max(100) }).optional(),
});
export type InstagramComment = z.infer<typeof commentSchema>;

const liveMediaSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string().regex(/^\d{1,64}$/),
        comments: z.object({ data: z.array(commentSchema).max(100) }).optional(),
      }),
    )
    .max(10),
});

/**
 * The live video of the account and its newest comments (at most 50), or null while the account is not live.
 * Meta lists only media that is live at the time of the request.
 */
export async function instagramLiveComments(
  accessToken: string,
  accountId: string,
): Promise<{ mediaId: string; comments: InstagramComment[] } | null> {
  const body = liveMediaSchema.parse(
    await graphGet(`/${accountId}/live_media`, {
      fields: "id,comments.limit(50){id,text,timestamp,from{id,username}}",
      access_token: accessToken,
    }),
  );
  const media = body.data[0];
  return media ? { mediaId: media.id, comments: media.comments?.data ?? [] } : null;
}
