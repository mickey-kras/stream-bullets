import { useEffect, useState, type ReactNode } from "react";
import { t } from "../../i18n";
import type { PageBlock } from "../../types";
import { errorMessage, postJson, requestJson } from "../api";
import { EmptyState } from "../common";
import { Avatar } from "../ui/avatar";
import { Icon } from "../ui/icon";
import { useToast } from "../ui/toast";
import { DateTime } from "../waitlist";
import { StepHeading } from "../overlay/step-heading";

interface BlockPage {
  blocks: PageBlock[];
  next: string | null;
}

/**
 * The Blocked accounts section of Streamer tools (docs/moderation.md). A blocked account can read the page but cannot
 * post, comment, vote, or react on it. The owner hides or shows the posts of an account and unblocks it here.
 */
export function BlockedSection(): ReactNode {
  const [blocks, setBlocks] = useState<PageBlock[] | null>(null);
  // The cursor of the next page of blocks, or null after the last page.
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string>("");
  const toast = useToast();

  useEffect((): (() => void) => {
    let current = true;
    requestJson<BlockPage>("/api/page-blocks").then(
      (value): void => {
        if (!current) return;
        setBlocks(value.blocks);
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
      const page = await requestJson<BlockPage>(`/api/page-blocks?cursor=${encodeURIComponent(cursor)}`);
      setBlocks((current) => [...(current ?? []), ...page.blocks]);
      setNext(page.next);
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    } finally {
      setLoading(false);
    }
  }

  async function setHidden(block: PageBlock, hidden: boolean): Promise<void> {
    setBusy(block.userId);
    setError("");
    try {
      await postJson<unknown>("/api/page-blocks", { action: "block", userId: block.userId, hide: hidden });
      setBlocks((current) =>
        (current ?? []).map((item: PageBlock) => (item.userId === block.userId ? { ...item, hidden } : item)),
      );
      toast(t(hidden ? "block.postsHidden" : "block.postsShown", { name: block.name }));
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    } finally {
      setBusy(null);
    }
  }

  async function unblock(block: PageBlock): Promise<void> {
    setBusy(block.userId);
    setError("");
    try {
      await postJson<unknown>("/api/page-blocks", { action: "unblock", userId: block.userId });
      setBlocks((current) => (current ?? []).filter((item: PageBlock) => item.userId !== block.userId));
      toast(t("block.unblocked", { name: block.name }));
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="ov-step" aria-labelledby="blocked-heading">
      <StepHeading id="blocked-heading" title={t("block.listTitle")} />
      <p className="muted">{t("block.listIntro")}</p>
      <p className="form-error" role="alert">
        {error}
      </p>
      {blocks === null && !error && <output className="muted">{t("account.loading")}</output>}
      {blocks?.length === 0 && (
        <EmptyState title={t("block.emptyTitle")} icon="shield-check">
          {t("block.emptyBody")}
        </EmptyState>
      )}
      {blocks && blocks.length > 0 && (
        <ul className="blocked-list">
          {blocks.map((block: PageBlock) => (
            <li key={block.userId} className="blocked-row">
              <span className="person">
                <Avatar url={block.avatar} preset={block.avatarPreset} className="avatar-32" />
                <span>
                  <strong>
                    <bdi>{block.name}</bdi>
                  </strong>
                  <span className="muted">
                    {" · "}
                    {t(block.source === "report" ? "block.byAdmin" : "block.byYou")} <DateTime time={block.createdAt} />
                  </span>
                  {block.hidden && <span className="author-badge warn">{t("block.hiddenBadge")}</span>}
                  {block.reason && <span className="blocked-reason">{block.reason}</span>}
                </span>
              </span>
              <span className="blocked-actions">
                <button
                  type="button"
                  disabled={busy !== null}
                  aria-label={t(block.hidden ? "block.showPostsLabel" : "block.hidePostsLabel", { name: block.name })}
                  onClick={() => {
                    void setHidden(block, !block.hidden);
                  }}
                >
                  <Icon name={block.hidden ? "eye" : "eye-off"} size={18} />
                  {t(block.hidden ? "block.showPosts" : "block.hidePosts")}
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  aria-label={t("block.unblockLabel", { name: block.name })}
                  onClick={() => {
                    void unblock(block);
                  }}
                >
                  <Icon name="approve" size={18} />
                  {t("block.unblock")}
                </button>
              </span>
            </li>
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
          {t("block.loadMore")}
        </button>
      )}
    </section>
  );
}
