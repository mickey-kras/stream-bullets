import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { APIError, betterAuth, type BetterAuthOptions, type User } from "better-auth";
import { addOAuthServerContext, createAuthMiddleware, getOAuthState, getSessionFromCtx } from "better-auth/api";
import { signupPolicy } from "../signup-policy";
import { importProviderPhoto } from "./provider-avatar.server";
import { genericOAuth, jwt } from "better-auth/plugins";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { ASSISTANT_SCOPES, isAssistantClientId, MCP_PATH } from "../lib/assistant";
import { clientMetadataFetch } from "./client-metadata-fetch.server";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "../../db/auth-schema";
import type { AppContext, AppEnv } from "../env";
import { LOCALES } from "../../db/enums";
import type { Locale } from "../i18n";
import type { Provider, Viewer } from "../types";
import { z } from "zod";
import { EXTERNAL_TIMEOUT_MS, getOrigin, HttpError } from "./http.server";
import { displayNameSchema, readDisplayPrefs, readKeepOriginal } from "./validation";

export { isPlaceholderEmail } from "./validation";

// Provider button order; each requires a complete credential pair.
const providerCredentials = (env: AppEnv): readonly (readonly [Provider, string | undefined, string | undefined])[] => [
  ["google", env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET],
  ["tiktok", env.TIKTOK_CLIENT_KEY, env.TIKTOK_CLIENT_SECRET],
  ["twitch", env.TWITCH_CLIENT_ID, env.TWITCH_CLIENT_SECRET],
  ["instagram", env.INSTAGRAM_CLIENT_ID, env.INSTAGRAM_CLIENT_SECRET],
];

// Incomplete provider credentials return 503.
export function configuredProviders(env: AppEnv): Provider[] {
  const providers: Provider[] = [];
  for (const [provider, id, secret] of providerCredentials(env)) {
    if (Boolean(id) !== Boolean(secret)) {
      throw new HttpError(503, `Both ${provider} OAuth credentials must be configured.`);
    }
    if (id && secret) providers.push(provider);
  }
  return providers;
}

// TikTok/Instagram use non-routable, unverified emails: never admin, displayed, or mailed. TikTok uses
// `{open_id}@tiktok.placeholder.invalid`; Instagram uses `{id}@instagram.invalid`.
export const PLACEHOLDER_DOMAINS = {
  tiktok: "tiktok.placeholder.invalid",
  instagram: "instagram.invalid",
} as const;

export function placeholderEmail(provider: keyof typeof PLACEHOLDER_DOMAINS, id: string): string {
  return `${id}@${PLACEHOLDER_DOMAINS[provider]}`;
}

// Only the owning provider may create its `.invalid` addresses; otherwise email lookup could block the real
// provider account.
export function placeholderAllowed(email: string, provider: string | null): boolean {
  const domain: string = email.toLowerCase().split("@").at(-1) ?? "";
  if (!/\.invalid\.?$/u.test(domain)) return true;
  return Object.entries(PLACEHOLDER_DOMAINS).some(([owner, owned]) => owner === provider && owned === domain);
}

// Provider from `/callback/:id` or `/oauth2/callback/:providerId`.
function signInProvider(context: { params?: Record<string, unknown> } | null): string | null {
  const value: unknown = context?.params?.id ?? context?.params?.providerId;
  return typeof value === "string" ? value : null;
}

const INSTAGRAM_TOKEN_URL = "https://api.instagram.com/oauth/access_token";
const INSTAGRAM_ME_URL = "https://graph.instagram.com/me?fields=user_id,username,name";

const instagramTokenSchema = z.union([
  z.object({ access_token: z.string().min(1), user_id: z.union([z.string(), z.number()]).optional() }),
  z.object({
    data: z
      .array(z.object({ access_token: z.string().min(1), user_id: z.union([z.string(), z.number()]).optional() }))
      .min(1),
  }),
]);
const instagramProfileSchema = z.object({
  user_id: z.union([z.string(), z.number()]).optional(),
  id: z.union([z.string(), z.number()]).optional(),
  username: z.string().optional(),
  name: z.string().optional(),
});

// Instagram Login requires professional accounts and Meta review. OAuth 2 uses form-post token exchange;
// responses may wrap values in `data[]`.
function instagramProvider(
  clientId: string,
  clientSecret: string,
): Parameters<typeof genericOAuth>[0]["config"][number] {
  return {
    providerId: "instagram",
    name: "Instagram",
    clientId,
    clientSecret,
    authorizationUrl: "https://www.instagram.com/oauth/authorize",
    tokenUrl: INSTAGRAM_TOKEN_URL,
    scopes: ["instagram_business_basic"],
    pkce: false,
    authentication: "post",
    async getToken({ code, redirectURI }) {
      const response = await fetch(INSTAGRAM_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: "authorization_code",
          redirect_uri: redirectURI,
          code,
        }),
        signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
      });
      if (!response.ok) throw new APIError("UNAUTHORIZED", { message: "Instagram sign-in failed." });
      const body = instagramTokenSchema.parse(await response.json());
      const token = "data" in body ? body.data[0] : body;
      return { accessToken: token.access_token, tokenType: "bearer" };
    },
    async getUserInfo(tokens) {
      if (!tokens.accessToken) return null;
      const response = await fetch(INSTAGRAM_ME_URL, {
        headers: { Authorization: `Bearer ${tokens.accessToken}` },
        signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      const profile = instagramProfileSchema.parse(await response.json());
      const id = String(profile.user_id ?? profile.id ?? "");
      if (!id) return null;
      return {
        id,
        name: profile.name || profile.username || "",
        email: placeholderEmail("instagram", id),
        emailVerified: false,
      };
    },
  };
}

function reliableProviderEmail(provider: string | undefined, profile: unknown): string | null {
  const parsed = z
    .object({
      email: z.string().trim().toLowerCase().email(),
      email_verified: z.literal(true),
      hd: z.unknown().optional(),
    })
    .safeParse(profile);
  if (!parsed.success) return null;
  const { email, hd } = parsed.data;
  if (provider === "twitch") return email;
  if (provider === "google" && (email.endsWith("@gmail.com") || (typeof hd === "string" && hd.length > 0)))
    return email;
  return null;
}

async function addSignInContext(additionalData: unknown): Promise<void> {
  const context = z
    .object({ acceptance: z.unknown().optional(), displayName: z.unknown().optional() })
    .safeParse(additionalData);
  if (!context.success) return;
  const acceptance = z
    .object({
      accepted: z.literal(true),
      minimumAge: z.literal(signupPolicy.minimumAge),
      termsVersion: z.literal(signupPolicy.termsVersion),
      privacyVersion: z.literal(signupPolicy.privacyVersion),
    })
    .safeParse(context.data.acceptance);
  if (acceptance.success) await addOAuthServerContext({ acceptedAt: Date.now(), ...signupPolicy });
  const displayName: unknown = context.data.displayName;
  if (displayName !== undefined) {
    const parsed = displayNameSchema.safeParse(displayName);
    if (!parsed.success)
      throw new APIError("BAD_REQUEST", {
        code: "INVALID_DISPLAY_NAME",
        message: "Enter a display name with 1 to 40 characters on one line.",
      });
    await addOAuthServerContext({ displayName: parsed.data });
  }
}

function authRequestHooks(env: AppEnv, origin: string): NonNullable<BetterAuthOptions["hooks"]> {
  return {
    before: createAuthMiddleware(async (ctx) => {
      if (!["/sign-in/social", "/sign-in/oauth2", "/link-social", "/unlink-account"].includes(ctx.path ?? "")) return;
      const body: unknown = ctx.body;
      const parsed = z.record(z.string(), z.unknown()).safeParse(body ?? {});
      // A body that is not an object has no fields; the checks below reject it as they did before.
      const fields: Record<string, unknown> = parsed.success ? parsed.data : {};
      if (ctx.path === "/sign-in/social" || ctx.path === "/sign-in/oauth2") {
        await addSignInContext(fields.additionalData);
      }
      if (ctx.path !== "/link-social" && ctx.path !== "/unlink-account") return;
      if (ctx.headers?.get("origin") !== origin)
        throw new APIError("FORBIDDEN", { message: "Use this site's account settings." });
      const session = await getSessionFromCtx(ctx, { disableCookieCache: true });
      if (!session) throw new APIError("UNAUTHORIZED", { message: "Sign in to continue." });
      if (Date.now() - session.session.createdAt.getTime() > RECENT_SIGN_IN_MS) {
        throw new APIError("FORBIDDEN", {
          code: "REAUTH_REQUIRED",
          message: "Sign in again before changing login methods.",
        });
      }
      if (ctx.path === "/link-social") {
        const providers: readonly string[] = configuredProviders(env);
        if (typeof fields.provider !== "string" || !providers.includes(fields.provider) || fields.idToken) {
          throw new APIError("BAD_REQUEST", {
            message: "Use a configured provider authorization to link an account.",
          });
        }
        await addOAuthServerContext({ linkingSession: session.session.id });
        return;
      }
      const accountId = z.string().min(1).max(128).safeParse(fields.accountId);
      if (!accountId.success) throw new APIError("BAD_REQUEST", { message: "Choose a linked account." });
      const removed = await env.DB.prepare(`DELETE FROM account WHERE id=? AND user_id=?
          AND EXISTS (SELECT 1 FROM account other WHERE other.user_id=? AND other.id<>?
            AND other.provider_id IN (SELECT value FROM json_each(?))) RETURNING id`)
        .bind(
          accountId.data,
          session.user.id,
          session.user.id,
          accountId.data,
          JSON.stringify(configuredProviders(env)),
        )
        .first();
      if (!removed)
        throw new APIError("BAD_REQUEST", {
          code: "LOGIN_METHOD_REQUIRED",
          message: "Keep at least one login method. Refresh the account list and try again.",
        });
      return ctx.json({ status: true });
    }),
  };
}

function authUserOptions(env: AppEnv): NonNullable<BetterAuthOptions["user"]> {
  return {
    async validateUserInfo({ user, source }, ctx) {
      const reliableEmail: string | null =
        source.method === "oauth" ? reliableProviderEmail(source.oauth?.providerId, source.oauth?.profile) : null;
      if (source.action === "create-user") {
        // Better Auth passes this same validated data object to its create hooks. input:false excludes this
        // field from both client input and provider-map copying.
        user.emailLinkVerified = reliableEmail !== null && reliableEmail === user.email;
        return;
      }
      if (source.action === "sign-in") {
        if (reliableEmail !== null) {
          await env.DB.prepare("UPDATE user SET email_link_verified=1 WHERE id=? AND email=?")
            .bind(user.id, reliableEmail)
            .run();
        }
        return;
      }
      if (source.action !== "link-account") return;
      const state = await getOAuthState();
      if (!state?.link) {
        const existing = await env.DB.prepare("SELECT email,email_verified,email_link_verified FROM user WHERE id=?")
          .bind(user.id)
          .first<{ email: string; email_verified: number; email_link_verified: number }>();
        if (
          user.emailVerified !== true ||
          existing?.email_verified !== 1 ||
          existing.email_link_verified !== 1 ||
          reliableEmail === null ||
          reliableEmail !== existing.email ||
          typeof user.email !== "string" ||
          user.email.trim().toLowerCase() !== existing.email.trim().toLowerCase()
        ) {
          return {
            error: "account_not_linked",
            errorDescription:
              "Verify your email or sign in with the original provider and connect this account in settings.",
          };
        }
        return;
      }
      const session = await getSessionFromCtx(ctx, { disableCookieCache: true });
      const reauth = { error: "reauth_required", errorDescription: "Sign in again and restart account linking." };
      if (!session) return reauth;
      if (
        state?.link?.userId !== session.user.id ||
        state.serverContext?.linkingSession !== session.session.id ||
        Date.now() - session.session.createdAt.getTime() > RECENT_SIGN_IN_MS
      ) {
        return reauth;
      }
      if (typeof user.email !== "string" || !user.email.trim()) {
        return {
          error: "account_not_linked",
          errorDescription: "Verify an email with this provider before connecting it.",
        };
      }
      const provider: string | undefined = source.oauth?.providerId;
      if (source.method !== "oauth" || !provider || !configuredProviders(env).includes(provider as Provider)) {
        return { error: "account_not_linked", errorDescription: "Choose a configured login provider." };
      }
      // Explicit linking proves both identities without email. Replace only this request's provider list;
      // preserve the shared list and automatic-linking policy.
      ctx.context.trustedProviders = [...ctx.context.trustedProviders, provider];
    },
    // App endpoints own display fields; OAuth validation owns email authority. Better Auth rejects client writes.
    additionalFields: {
      emailLinkVerified: { type: "boolean", required: false, input: false, returned: false, defaultValue: false },
      avatarPreset: { type: "number", required: false, input: false },
      locale: { type: "string", required: false, input: false },
      displayPrefs: { type: "string", required: false, input: false },
      keepOriginal: { type: "string", required: false, input: false },
    },
  };
}

function authDatabaseHooks(env: AppEnv): NonNullable<BetterAuthOptions["databaseHooks"]> {
  return {
    user: {
      create: {
        async before(
          user: User & Record<string, unknown>,
          context: { params?: Record<string, unknown> } | null,
        ): Promise<{ data: User & Record<string, unknown> }> {
          if (!placeholderAllowed(user.email, signInProvider(context))) {
            throw new APIError("BAD_REQUEST", {
              code: "PLACEHOLDER_EMAIL",
              message: "This provider gave an address that StreamBullets cannot use. Sign in with another provider.",
            });
          }
          const state = await getOAuthState();
          if (
            typeof state?.serverContext?.acceptedAt !== "number" ||
            state.serverContext.minimumAge !== signupPolicy.minimumAge ||
            state.serverContext.termsVersion !== signupPolicy.termsVersion ||
            state.serverContext.privacyVersion !== signupPolicy.privacyVersion
          ) {
            throw new APIError("BAD_REQUEST", {
              code: "ELIGIBILITY_REQUIRED",
              message: "Confirm that you are 16 or older and accept the terms before signing up.",
            });
          }
          const name = displayNameSchema.safeParse(state.serverContext.displayName ?? user.name);
          if (!name.success) {
            throw new APIError("BAD_REQUEST", {
              code: "INVALID_DISPLAY_NAME",
              message: "Enter a display name with 1 to 40 characters on one line, then try again.",
            });
          }
          return { data: { ...user, name: name.data } };
        },
        async after(user, context): Promise<void> {
          await env.DB.prepare("UPDATE user SET image=NULL WHERE id=?").bind(user.id).run();
          if (user.image) await importProviderPhoto(env, user.id, user.image, signInProvider(context));
        },
      },
    },
    session: {
      create: {
        async before(session) {
          const state = await getOAuthState();
          const acceptance = z
            .object({
              acceptedAt: z.number().int().positive(),
              minimumAge: z.number().int().positive(),
              termsVersion: z.string().min(1),
              privacyVersion: z.string().min(1),
            })
            .safeParse(state?.serverContext);
          if (acceptance.success) {
            await env.DB.prepare(`INSERT INTO signup_acceptance(user_id,accepted_at,minimum_age,terms_version,privacy_version)
                VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO NOTHING`)
              .bind(
                session.userId,
                acceptance.data.acceptedAt,
                acceptance.data.minimumAge,
                acceptance.data.termsVersion,
                acceptance.data.privacyVersion,
              )
              .run();
          }
          return { data: session };
        },
      },
    },
  };
}

// Endpoints of the OAuth provider that the integration does not use. Assistants register through CIMD only, and
// streamers revoke a grant with the application endpoint, which also deletes its tokens.
const UNUSED_OAUTH_PATHS: readonly string[] = [
  "/token",
  "/oauth2/create-client",
  "/oauth2/get-client",
  "/oauth2/get-clients",
  "/oauth2/update-client",
  "/oauth2/delete-client",
  "/oauth2/client/rotate-secret",
  "/oauth2/client/rotate-keys",
  "/oauth2/public-client",
  "/oauth2/public-client-prelogin",
  "/oauth2/get-consent",
  "/oauth2/get-consents",
  "/oauth2/update-consent",
  "/oauth2/delete-consent",
  "/oauth2/register",
  "/oauth2/introspect",
  "/oauth2/userinfo",
  "/oauth2/end-session",
  "/oauth2/end-session/confirm",
  "/admin/oauth2/create-client",
  "/admin/oauth2/update-client",
  "/admin/oauth2/resources",
  "/admin/oauth2/resources/:identifier",
  "/admin/oauth2/resources/:identifier/clients/:client_id",
];

// The OAuth 2.1 authorization server of the MCP endpoint (docs/assistant-integration.md). Access tokens are JWTs for
// the MCP resource only. Dynamic client registration stays off: Claude and ChatGPT identify with a CIMD.
function assistantPlugins(origin: string): NonNullable<BetterAuthOptions["plugins"]> {
  return [
    jwt({ disableSettingJwtHeader: true }),
    mcp({
      loginPage: "/sign-in",
      consentPage: "/assistants/consent",
      resource: `${origin}${MCP_PATH}`,
      scopes: [...ASSISTANT_SCOPES],
    }),
    // A new plugin instance for each request has an empty metadata cache, so each authorization and token request
    // fetches the document again. A shared instance would share promises across requests, which Workers forbids.
    cimd({
      fetchClientMetadataResource: clientMetadataFetch(),
      metadataProfile: "mcp-2026-07-28",
      isMetadataDocumentUrlAllowed: isAssistantClientId,
    }),
  ];
}

export function createAuth(env: AppEnv): ReturnType<typeof betterAuth> {
  const origin: string = getOrigin(env);
  const secure: boolean = origin.startsWith("https:");
  if (typeof env.BETTER_AUTH_SECRET !== "string" || env.BETTER_AUTH_SECRET.length < 32) {
    throw new HttpError(503, "Authentication secret is not configured.");
  }
  configuredProviders(env);
  const options: BetterAuthOptions = {
    appName: "StreamBullets",
    baseURL: origin,
    basePath: "/api/auth",
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: [origin],
    database: drizzleAdapter(drizzle(env.DB), { provider: "sqlite", schema, transaction: false }),
    onAPIError: { errorURL: `${origin}/sign-in` },
    hooks: authRequestHooks(env, origin),
    user: authUserOptions(env),
    databaseHooks: authDatabaseHooks(env),
    socialProviders: {
      ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: env.GOOGLE_CLIENT_ID,
              clientSecret: env.GOOGLE_CLIENT_SECRET,
              // Without this, Better Auth asks Google for incremental authorization, and the sign-in token would
              // also carry the YouTube scope of a connected channel.
              includeGrantedScopes: false,
              mapProfileToUser: (profile) => ({
                email: profile.email?.trim().toLowerCase(),
                emailVerified: profile.email_verified === true,
              }),
            },
          }
        : {}),
      ...(env.TWITCH_CLIENT_ID && env.TWITCH_CLIENT_SECRET
        ? {
            twitch: {
              clientId: env.TWITCH_CLIENT_ID,
              clientSecret: env.TWITCH_CLIENT_SECRET,
              mapProfileToUser: (profile) => ({
                email: profile.email?.trim().toLowerCase(),
                emailVerified: profile.email_verified === true,
              }),
            },
          }
        : {}),
      ...(env.TIKTOK_CLIENT_KEY && env.TIKTOK_CLIENT_SECRET
        ? {
            tiktok: { clientKey: env.TIKTOK_CLIENT_KEY, clientSecret: env.TIKTOK_CLIENT_SECRET },
          }
        : {}),
    },
    plugins: [
      ...(env.INSTAGRAM_CLIENT_ID && env.INSTAGRAM_CLIENT_SECRET
        ? [genericOAuth({ config: [instagramProvider(env.INSTAGRAM_CLIENT_ID, env.INSTAGRAM_CLIENT_SECRET)] })]
        : []),
      ...assistantPlugins(origin),
    ],
    account: {
      encryptOAuthTokens: true,
      accountLinking: {
        enabled: true,
        disableImplicitLinking: false,
        trustedProviders: [],
        requireLocalEmailVerified: true,
        allowDifferentEmails: true,
        allowUnlinkingAll: false,
        updateUserInfoOnLink: false,
      },
    },
    disabledPaths: ["/update-user", "/oauth2/link", ...UNUSED_OAUTH_PATHS],
    session: {
      cookieCache: { enabled: false },
    },
    advanced: {
      disableOriginCheck: false,
      disableCSRFCheck: false,
      // Better Auth otherwise prepends __Secure- even to a custom __Host- name.
      useSecureCookies: false,
      cookiePrefix: secure ? "__Secure-stream-bullets" : "stream-bullets",
      defaultCookieAttributes: { secure },
      cookies: {
        session_token: { name: `${secure ? "__Host-" : ""}stream-bullets.session_token` },
      },
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    rateLimit: { enabled: true, storage: "database", window: 60, max: 60 },
    logger: {
      level: "warn",
      log(level: "debug" | "info" | "warn" | "error"): void {
        if (level === "error") console.error("authentication_error");
        else if (level === "warn") console.warn("authentication_warning");
      },
    },
  };
  return betterAuth(options);
}

// Server-only viewer/session pair for per-session step-up.
export async function getViewerSession(
  request: Request,
  context: AppContext,
): Promise<{ viewer: Viewer; sessionId: string } | null> {
  const { response, headers } = await createAuth(context.env).api.getSession({
    headers: request.headers,
    query: { disableCookieCache: true },
    returnHeaders: true,
  });
  for (const cookie of headers.getSetCookie()) {
    context.responseHeaders.append("Set-Cookie", cookie);
  }
  if (!response) return null;
  return { viewer: viewerValue(response.user), sessionId: response.session.id };
}

// Fresh-session window for account deletion and channel connection changes.
export const RECENT_SIGN_IN_MS = 10 * 60 * 1000;

// Require a session newer than `RECENT_SIGN_IN_MS`; stolen old cookies cannot delete accounts or change channels.
// Return 403 `reauth_required` with `message` for client reauthentication.
export async function requireRecentSignIn(
  request: Request,
  env: AppEnv,
  now: number = Date.now(),
  message: string = "Sign in again to delete your account.",
): Promise<void> {
  const result = await createAuth(env).api.getSession({
    headers: request.headers,
    query: { disableCookieCache: true },
  });
  if (!result) throw new HttpError(401, "Sign in to continue.");
  if (now - result.session.createdAt.getTime() > RECENT_SIGN_IN_MS)
    throw new HttpError(403, message, "reauth_required");
}

export async function getViewer(request: Request, context: AppContext): Promise<Viewer | null> {
  return (await getViewerSession(request, context))?.viewer ?? null;
}

export function viewerValue(account: User & Record<string, unknown>): Viewer {
  const avatar: string = `/images/avatar/${encodeURIComponent(account.id)}`;
  const preset = account.avatarPreset;
  const locale = account.locale;
  return {
    id: account.id,
    name: account.name,
    avatar: account.image === avatar ? avatar : null,
    avatarPreset: typeof preset === "number" && Number.isInteger(preset) && preset >= 0 && preset <= 17 ? preset : null,
    locale: typeof locale === "string" && (LOCALES as readonly string[]).includes(locale) ? (locale as Locale) : null,
    displayPrefs: readDisplayPrefs(account.displayPrefs),
    keepOriginal: readKeepOriginal(account.keepOriginal),
  };
}
