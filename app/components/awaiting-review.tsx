import { useEffect, useState, type ReactNode } from "react";
import { t } from "../i18n";
import { HELD_KIND_LABELS, reviewText } from "../lib/post-review";
import type { OwnHeldPost } from "../types";
import { errorMessage, postJson, requestJson } from "./api";
import { Icon } from "./ui/icon";

interface OwnHeldPage {
  items: OwnHeldPost[];
  next: string | null;
}

/** The address of one page of the own held posts in one place: the board (no entry), or the comments of one entry. */
export function heldUrl(handle: string, entryId: string | null, cursor: string | null = null): string {
  const query = new URLSearchParams();
  if (entryId !== null) query.set("entry", entryId);
  if (cursor !== null) query.set("cursor", cursor);
  const search: string = query.toString();
  const suffix: string = search === "" ? "" : `?${search}`;
  return `/api/streamers/${encodeURIComponent(handle)}/held${suffix}`;
}

/** The posts of `added` that `current` does not hold yet, after `current`. */
export function appendNew(current: readonly OwnHeldPost[], added: readonly OwnHeldPost[]): OwnHeldPost[] {
  const ids = new Set<string>(current.map((item: OwnHeldPost): string => item.id));
  return [...current, ...added.filter((item: OwnHeldPost): boolean => !ids.has(item.id))];
}

/** The list shows while it has posts, or older posts to load after the author deleted the loaded ones. */
export function showsAwaiting(items: readonly OwnHeldPost[], next: string | null): boolean {
  return items.length > 0 || next !== null;
}

/** The topic and poll lists show the own held topics and polls of a signed-in viewer. */
export function boardShowsHeld(viewer: unknown, view: string): boolean {
  return Boolean(viewer) && (view === "topics" || view === "polls");
}

/**
 * The own posts of the viewer that wait for review by the page owner (docs/moderation.md#ai-review), marked "Awaiting
 * review". Only their author sees this list: nobody else sees a held post. The author can delete one. `version`
 * loads the list again after a post.
 */
export function AwaitingReview({
  handle,
  entryId,
  version,
}: Readonly<{ handle: string; entryId: string | null; version: number }>): ReactNode {
  const [items, setItems] = useState<OwnHeldPost[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string>("");

  useEffect((): (() => void) => {
    let current = true;
    requestJson<OwnHeldPage>(heldUrl(handle, entryId)).then(
      (value): void => {
        if (!current) return;
        setItems(value.items);
        setNext(value.next);
      },
      // Without the list, the page shows no held posts. The posts stay in the queue of the owner.
      (): void => undefined,
    );
    return (): void => {
      current = false;
    };
  }, [handle, entryId, version]);

  async function loadMore(cursor: string): Promise<void> {
    setBusy(true);
    setError("");
    try {
      const page = await requestJson<OwnHeldPage>(heldUrl(handle, entryId, cursor));
      setItems((current: OwnHeldPost[]): OwnHeldPost[] => appendNew(current, page.items));
      setNext(page.next);
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    } finally {
      setBusy(false);
    }
  }

  async function withdraw(item: OwnHeldPost): Promise<void> {
    setBusy(true);
    setError("");
    try {
      await postJson<unknown>("/api/held", { action: "withdraw", id: item.id });
      setItems((current) => current.filter((value: OwnHeldPost) => value.id !== item.id));
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    } finally {
      setBusy(false);
    }
  }

  if (!showsAwaiting(items, next)) return null;
  return (
    <section
      className="awaiting-review"
      aria-label={t(entryId === null ? "review.awaitingTitle" : "review.awaitingComments")}
    >
      <p>{t("review.awaitingIntro")}</p>
      <ul>
        {items.map((item: OwnHeldPost) => (
          <li key={item.id}>
            <span dir="auto">
              <span className="awaiting-badge">
                <Icon name="pending" size={16} />
                {t("review.awaiting")}
              </span>
              <strong>{t(HELD_KIND_LABELS[item.kind])}:</strong> {reviewText(item)}
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                void withdraw(item);
              }}
            >
              <Icon name="trash" size={18} />
              {t("review.withdraw")}
            </button>
          </li>
        ))}
      </ul>
      {next !== null && (
        <button
          type="button"
          className="load-more"
          disabled={busy}
          onClick={() => {
            void loadMore(next);
          }}
        >
          {t("review.loadMore")}
        </button>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
