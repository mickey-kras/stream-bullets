import { useEffect, useState, type ReactNode } from "react";
import { t } from "../i18n";
import { HELD_KIND_LABELS, reviewText } from "../lib/post-review";
import type { OwnHeldPost } from "../types";
import { errorMessage, postJson, requestJson } from "./api";
import { Icon } from "./ui/icon";

/** The own held posts of one place: the topics and polls of the page (no entry), or the comments of one entry. */
export function heldHere(items: readonly OwnHeldPost[], entryId: string | null): OwnHeldPost[] {
  return items.filter((item: OwnHeldPost): boolean =>
    entryId === null ? item.entryId === null : item.entryId === entryId,
  );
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
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string>("");

  useEffect((): (() => void) => {
    let current = true;
    requestJson<{ items: OwnHeldPost[] }>(`/api/streamers/${encodeURIComponent(handle)}/held`).then(
      (value): void => {
        if (current) setItems(value.items);
      },
      // Without the list, the page shows no held posts. The posts stay in the queue of the owner.
      (): void => undefined,
    );
    return (): void => {
      current = false;
    };
  }, [handle, version]);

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

  const shown: OwnHeldPost[] = heldHere(items, entryId);
  if (shown.length === 0) return null;
  return (
    <section
      className="awaiting-review"
      aria-label={t(entryId === null ? "review.awaitingTitle" : "review.awaitingComments")}
    >
      <p>{t("review.awaitingIntro")}</p>
      <ul>
        {shown.map((item: OwnHeldPost) => (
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
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
