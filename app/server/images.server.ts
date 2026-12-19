import { imageSize } from "image-size";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { streamers } from "../../db/schema";
import type { AppEnv } from "../env";
import { assertStreamerWritable } from "./access.server";
import { mapLimit, r2Pages } from "./concurrency";
import { HttpError, readBody } from "./http.server";
import { stripImageMetadata } from "./image-metadata";

const types: Readonly<Record<string, string>> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

// Account picture, page background and page logo use stable public addresses and immutable R2 versions.
export const IMAGE_KINDS = ["avatar", "background", "logo"] as const;
export type ImageKind = (typeof IMAGE_KINDS)[number];

/** The address of the background or the logo of a page, only when it is the image of the owner `ownerId`. */
export function ownedImage(kind: "background" | "logo", ownerId: string, value: string | null): string | null {
  return value === `/images/${kind}/${encodeURIComponent(ownerId)}` ? value : null;
}

export function isImageKind(value: string): value is ImageKind {
  return (IMAGE_KINDS as readonly string[]).includes(value);
}

export function validateImage(bytes: Uint8Array, contentType: string | null): string {
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES)
    throw new HttpError(413, "Choose an image up to 5 MB.", "invalid_image");
  let dimensions: ReturnType<typeof imageSize>;
  try {
    dimensions = imageSize(bytes);
  } catch {
    throw new HttpError(400, "Choose a valid PNG, JPEG, or WebP image.", "invalid_image");
  }
  const mime = dimensions.type ? types[dimensions.type] : undefined;
  if (!mime || mime !== contentType) throw new HttpError(415, "Choose a PNG, JPEG, or WebP image.", "invalid_image");
  if (
    !dimensions.width ||
    !dimensions.height ||
    dimensions.width > 8192 ||
    dimensions.height > 8192 ||
    dimensions.width * dimensions.height > 16_000_000
  ) {
    throw new HttpError(400, "Choose an image up to 16 million pixels and 8192 pixels per side.");
  }
  return mime;
}

export async function uploadImage(request: Request, env: AppEnv, userId: string, kind: string): Promise<string> {
  if (!isImageKind(kind)) throw new HttpError(404, "Image type not found.");
  const db = drizzle(env.DB);
  const profile = (await db.select().from(streamers).where(eq(streamers.ownerId, userId)).limit(1))[0];
  if (kind !== "avatar") {
    // Page images belong to the page, so a frozen or suspended page cannot change them.
    if (!profile) throw new HttpError(403, "Create a streamer profile first.");
    await assertStreamerWritable(env, profile.id, userId);
  }
  const bytes = await readBody(request, MAX_IMAGE_BYTES);
  const contentType = validateImage(bytes, request.headers.get("Content-Type"));
  const clean: Uint8Array = stripImageMetadata(bytes, contentType);
  const path = `${kind}/${userId}`;
  const previous = await imageStorageKey(env, userId, kind);
  const version = crypto.randomUUID();
  const key = `${path}/${version}`;
  const url = `/images/${path}`;
  await env.IMAGES.put(key, clean, { httpMetadata: { contentType, cacheControl: "no-cache" } });
  const publish = env.DB.prepare(
    "INSERT INTO image_versions (owner_id,kind,version) VALUES (?,?,?) ON CONFLICT(owner_id,kind) DO UPDATE SET version=excluded.version",
  ).bind(userId, kind, version);
  const statements: D1PreparedStatement[] =
    kind === "avatar"
      ? [
          env.DB.prepare("UPDATE user SET image = ?, updated_at = ? WHERE id = ?").bind(url, Date.now(), userId),
          env.DB.prepare("UPDATE streamers SET avatar = ? WHERE owner_id = ?").bind(url, userId),
          publish,
        ]
      : [env.DB.prepare(`UPDATE streamers SET ${kind}=? WHERE owner_id=?`).bind(url, userId), publish];
  try {
    await env.DB.batch(statements);
  } catch (error: unknown) {
    // Nothing refers to the new object: remove it, so a failed save leaves no file behind.
    await env.IMAGES.delete(key).catch((): void => console.error("Unpublished image cleanup failed."));
    throw error;
  }
  try {
    await env.IMAGES.delete(previous);
  } catch (error: unknown) {
    console.error("Previous image cleanup failed.", { cause: error instanceof Error ? error.name : "unknown" });
  }
  return url;
}

// Remove the upload so the preset wins; page logos also fall back to it.
export async function deleteAvatar(env: AppEnv, userId: string): Promise<void> {
  const url = `/images/avatar/${userId}`;
  const key = await imageStorageKey(env, userId, "avatar");
  await env.DB.batch([
    env.DB.prepare("UPDATE user SET image = NULL, updated_at = ? WHERE id = ? AND image = ?").bind(
      Date.now(),
      userId,
      url,
    ),
    env.DB.prepare("UPDATE streamers SET avatar = NULL WHERE owner_id = ? AND avatar = ?").bind(userId, url),
  ]);
  await env.IMAGES.delete([...new Set([key, `avatar/${userId}`])]);
}

// `DELETE /api/images/logo`: the page goes back to the owner's profile picture.
export async function deleteLogo(env: AppEnv, userId: string): Promise<void> {
  const db = drizzle(env.DB);
  const profile = (await db.select().from(streamers).where(eq(streamers.ownerId, userId)).limit(1))[0];
  if (!profile) throw new HttpError(403, "Create a streamer profile first.");
  await assertStreamerWritable(env, profile.id, userId);
  const key = await imageStorageKey(env, userId, "logo");
  await db.update(streamers).set({ logo: null }).where(eq(streamers.id, profile.id));
  await env.IMAGES.delete([...new Set([key, `logo/${userId}`])]);
}

export async function imageStorageKey(env: AppEnv, userId: string, kind: ImageKind): Promise<string> {
  const row = await env.DB.prepare("SELECT version FROM image_versions WHERE owner_id=? AND kind=?")
    .bind(userId, kind)
    .first<{ version: string }>();
  const path = `${kind}/${userId}`;
  return row ? `${path}/${row.version}` : path;
}

export async function deleteImageObjects(env: AppEnv, userId: string, kind: ImageKind): Promise<void> {
  const path = `${kind}/${userId}`;
  await env.IMAGES.delete(path);
  for await (const page of r2Pages(env.IMAGES, { prefix: `${path}/` })) {
    if (page.objects.length) await env.IMAGES.delete(page.objects.map((object) => object.key));
  }
}

// Prefixes one cleanup run removes at most.
const CLEANUP_BATCH = 100;
// Prefixes that one cleanup run removes at once.
const CLEANUP_CONCURRENCY = 4;

// Removes the image prefixes that `image_cleanup` holds: one account after its deletion, or the oldest rows for the
// hourly job. Each delete is idempotent and a row goes only after its objects, so a failure leaves the row for the
// next run. One failure does not stop the other kinds. Returns the number of prefixes that failed.
export async function cleanUpImages(env: AppEnv, ownerId: string | null = null): Promise<number> {
  const { results } = await env.DB.prepare(
    "SELECT owner_id,kind FROM image_cleanup WHERE ?1 IS NULL OR owner_id=?1 ORDER BY created_at LIMIT ?2",
  )
    .bind(ownerId, CLEANUP_BATCH)
    .all<{ owner_id: string; kind: ImageKind }>();
  // The prefixes are independent; within one, the row still goes only after its objects.
  const outcomes = await mapLimit(
    results,
    CLEANUP_CONCURRENCY,
    async (row: { owner_id: string; kind: ImageKind }): Promise<boolean> => {
      try {
        await deleteImageObjects(env, row.owner_id, row.kind);
        await env.DB.prepare("DELETE FROM image_cleanup WHERE owner_id=? AND kind=?")
          .bind(row.owner_id, row.kind)
          .run();
        return true;
      } catch (error: unknown) {
        // Only the error class: R2 messages can name the account's keys.
        console.error("account_image_delete_failed", {
          kind: row.kind,
          cause: error instanceof Error ? error.name : "unknown",
        });
        return false;
      }
    },
  );
  return outcomes.filter((removed: boolean): boolean => !removed).length;
}

// Hourly: retries the prefixes that a deletion left. A failure fails the run, so the cron alert shows it.
export async function retryImageCleanup(env: AppEnv): Promise<void> {
  const failed = await cleanUpImages(env);
  if (failed > 0) throw new Error(`${failed} image prefixes of deleted accounts could not be removed.`);
}

async function openImageCache(): Promise<Pick<Cache, "match" | "put"> | undefined> {
  if (typeof caches === "undefined") return undefined;
  try {
    return await caches.open("public-images");
  } catch (error: unknown) {
    console.error("Image cache open failed.", { cause: error instanceof Error ? error.name : "unknown" });
    return undefined;
  }
}

async function matchImageCache(cache: Pick<Cache, "match">, key: string): Promise<Response | undefined> {
  try {
    return await cache.match(key);
  } catch (error: unknown) {
    console.error("Image cache lookup failed.", { cause: error instanceof Error ? error.name : "unknown" });
    return undefined;
  }
}

async function writeImageCache(cache: Pick<Cache, "put">, key: string, response: Response): Promise<void> {
  try {
    await cache.put(key, response.clone());
  } catch (error: unknown) {
    console.error("Image cache write failed.", { cause: error instanceof Error ? error.name : "unknown" });
  }
}

async function readImageResponse(
  env: AppEnv,
  path: string,
  version: string | null,
  cache: Pick<Cache, "match" | "put"> | undefined,
): Promise<Response | null> {
  const key: string | null =
    version && cache ? `${env.APP_ORIGIN}/images/${path}?version=${encodeURIComponent(version)}` : null;
  if (key && cache) {
    const response: Response | undefined = await matchImageCache(cache, key);
    if (response) return response;
  }
  const object = await env.IMAGES.get(version ? `${path}/${version}` : path);
  if (!object) return null;
  const response = new Response(object.body, {
    headers: {
      "Cache-Control": "public, max-age=3600",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
      "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
      ETag: object.httpEtag,
    },
  });
  if (key && cache) {
    await writeImageCache(cache, key, response);
  }
  return response;
}

export async function serveImage(
  env: AppEnv,
  path: string,
  method: string,
  cache?: Pick<Cache, "match" | "put">,
): Promise<Response> {
  if (!/^(avatar|background|logo)\/[a-zA-Z0-9_-]{1,128}$/.test(path)) throw new HttpError(404, "Image not found.");
  const [kind, userId] = path.split("/");
  const url = `/images/${path}`;
  const reference =
    kind === "avatar"
      ? env.DB.prepare(`SELECT v.version FROM user u LEFT JOIN image_versions v
          ON v.owner_id=u.id AND v.kind=? WHERE u.id=? AND u.image=?`).bind(kind, userId, url)
      : env.DB.prepare(`SELECT v.version FROM streamers s LEFT JOIN image_versions v
          ON v.owner_id=s.owner_id AND v.kind=? WHERE s.owner_id=? AND s.${kind}=?`).bind(kind, userId, url);
  let retry = true;
  for (;;) {
    const live = await reference.first<{ version: string | null }>();
    if (!live) throw new HttpError(404, "Image not found.");
    if (live.version && !cache) cache = await openImageCache();
    const response: Response | null = await readImageResponse(env, path, live.version, cache);
    if (!response && retry) {
      retry = false;
      continue;
    }
    if (!response) throw new HttpError(404, "Image not found.");
    const headers = new Headers(response.headers);
    // Stable public URLs can change, so browsers reuse an image for one minute at most.
    headers.set("Cache-Control", "public, max-age=60, must-revalidate");
    return new Response(method === "HEAD" ? null : response.body, { headers });
  }
}

export interface ImageRecord {
  kind: ImageKind;
  url: string;
  contentType: string | null;
  bytes: number;
  uploadedAt: string;
}

export async function imageRecords(env: AppEnv, userId: string, origin: string): Promise<ImageRecord[]> {
  // One lookup per kind, all at once; the records keep the order of IMAGE_KINDS.
  const records = await Promise.all(
    IMAGE_KINDS.map(async (kind: ImageKind): Promise<ImageRecord | null> => {
      const object = await env.IMAGES.head(await imageStorageKey(env, userId, kind));
      if (!object) return null;
      return {
        kind,
        url: `${origin}/images/${kind}/${encodeURIComponent(userId)}`,
        contentType: object.httpMetadata?.contentType ?? null,
        bytes: object.size,
        uploadedAt: object.uploaded.toISOString(),
      };
    }),
  );
  return records.filter((record: ImageRecord | null): record is ImageRecord => record !== null);
}
