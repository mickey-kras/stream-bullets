import { useEffect, useState, type ReactNode } from "react";
import { t } from "../../i18n";
import type { HeldPost } from "../../types";
import { errorMessage, postJson, requestJson } from "../api";
import { EmptyState } from "../common";
import { useToast } from "../ui/toast";
import { StepHeading } from "../overlay/step-heading";
import { ReviewCard, type ReviewAction } from "./review-card";

interface HeldPage {
  items: HeldPost[];
  next: string | null;
}

const DONE: Readonly<Record<ReviewAction, "review.approved" | "review.removed" | "review.blocked">> = {
  approve: "review.approved",
  remove: "review.removed",
  block: "review.blocked",
};

/** Whether an action on `item` removes `value`: the post, and for a block the author's posts on its page. */
export function resolvedBy(value: HeldPost, item: HeldPost, action: ReviewAction): boolean {
  if (value.id === item.id) return true;
  return action === "block" && value.author.id === item.author.id && value.page.handle === item.page.handle;
}

/**
 * The review queue of Streamer tools (docs/moderation.md#ai-review): the posts on the own page that the AI review
 * held. Only the owner and each author see them. The owner approves, removes, or blocks the author. Nothing happens
 * to a held post on its own.
 */
export function ReviewSection(): ReactNode {
  const [items, setItems] = useState<HeldPost[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string>("");
  const toast = useToast();

  useEffect((): (() => void) => {
    let current = true;
    requestJson<HeldPage>("/api/held").then(
      (value): void => {
        if (!current) return;
        setItems(value.items);
        setNext(value.next);
      },
      (error_: unknown): void => {
        if (current) setError(errorMessage(error_));
      },
    );
    return (): void => {
      current = false;
    };
  }, []);

  async function loadMore(cursor: string): Promise<void> {
    setLoading(true);
    setError("");
    try {
      const page = await requestJson<HeldPage>(`/api/held?cursor=${encodeURIComponent(cursor)}`);
      setItems((current) => [...(current ?? []), ...page.items]);
      setNext(page.next);
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    } finally {
      setLoading(false);
    }
  }

  async function act(item: HeldPost, action: ReviewAction): Promise<void> {
    setBusy(item.id);
    setError("");
    try {
      await postJson<unknown>("/api/held", { action, id: item.id });
      setItems((current) => (current ?? []).filter((value: HeldPost) => !resolvedBy(value, item, action)));
      toast(t(DONE[action], { name: item.author.name }));
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="ov-step tools-review" aria-labelledby="review-heading">
      <StepHeading id="review-heading" title={t("review.title")} />
      <p className="muted">{t("review.intro")}</p>
      <p className="form-error" role="alert">
        {error}
      </p>
      {items === null && !error && <output className="muted">{t("account.loading")}</output>}
      {items?.length === 0 && (
        <EmptyState title={t("review.emptyTitle")} icon="shield-check">
          {t("review.emptyBody")}
        </EmptyState>
      )}
      {items && items.length > 0 && (
        <ul className="review-list">
          {items.map((item: HeldPost) => (
            <ReviewCard
              key={item.id}
              item={item}
              busy={busy !== null}
              onAction={(value: HeldPost, action: ReviewAction) => {
                void act(value, action);
              }}
            />
          ))}
        </ul>
      )}
      {next !== null && (
        <button
          type="button"
          className="load-more"
          disabled={loading}
          onClick={() => {
            void loadMore(next);
          }}
        >
          {t("review.loadMore")}
        </button>
      )}
    </section>
  );
}
