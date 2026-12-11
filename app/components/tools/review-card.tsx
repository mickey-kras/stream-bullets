import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { getLocale, t } from "../../i18n";
import { HELD_FLAG_LABELS, HELD_KIND_LABELS, reviewText } from "../../lib/post-review";
import { paths } from "../../lib/shell";
import type { HeldPost, ReportTranslation } from "../../types";
import { postJson } from "../api";
import { TranslatedFrom } from "../translated-from";
import { Avatar } from "../ui/avatar";
import { Icon } from "../ui/icon";
import { DateTime } from "../waitlist";

/** An action of the owner on a held post. */
export type ReviewAction = "approve" | "remove" | "block";

/**
 * The text of a held post in the language of the owner. The list gives a stored translation. Without one, the card
 * asks the server one time. A failure shows the original text.
 */
function useHeldTranslation(item: HeldPost): ReportTranslation | null {
  const [loaded, setLoaded] = useState<ReportTranslation | null>(null);
  const missing: boolean = item.translation === undefined;
  useEffect((): (() => void) | undefined => {
    if (!missing) return undefined;
    let current = true;
    postJson<{ translation: ReportTranslation | null }>("/api/held/translation", {
      id: item.id,
      locale: getLocale(),
    }).then(
      (result): void => {
        if (current) setLoaded(result.translation);
      },
      (): void => undefined,
    );
    return (): void => {
      current = false;
    };
  }, [missing, item.id]);
  return item.translation === undefined ? loaded : item.translation;
}

/** The held text, translated when a translation exists, with "Translated from X · Show original". */
function HeldText({ item }: Readonly<{ item: HeldPost }>): ReactNode {
  const translation: ReportTranslation | null = useHeldTranslation(item);
  const [original, setOriginal] = useState<boolean>(false);
  const shown: string = translation && !original ? translation.text : reviewText(item);
  return (
    <div className="report-text">
      <blockquote className="report-snapshot" dir="auto">
        {shown}
      </blockquote>
      {translation && (
        <p className="comment-translation">
          {!original && <TranslatedFrom from={translation.from} />}
          <button type="button" aria-pressed={original} onClick={() => setOriginal((value: boolean) => !value)}>
            <Icon name="translate" size={16} />
            {original ? t("discussion.showTranslation") : t("discussion.showOriginal")}
          </button>
        </p>
      )}
    </div>
  );
}

/** Where a comment or an edit was written: a link to its topic or poll. */
function Context({ item }: Readonly<{ item: HeldPost }>): ReactNode {
  return (
    <>
      {item.page.official && (
        <span className="muted">
          {" · "}
          <Link to={paths.streamer(item.page.handle)}>
            <bdi>{item.page.name}</bdi>
          </Link>
        </span>
      )}
      <EntryLink item={item} />
    </>
  );
}

/** The topic or poll of a comment or an edit. */
function EntryLink({ item }: Readonly<{ item: HeldPost }>): ReactNode {
  if (!item.entry) return null;
  const view: string = item.entry.kind === "topic" ? "topics" : "polls";
  const href = `${paths.streamer(item.page.handle)}?view=${view}&entry=${item.entry.id}`;
  return (
    <span className="muted">
      {" · "}
      {t("review.on")}{" "}
      <Link to={href}>
        <bdi>{item.entry.title}</bdi>
      </Link>
    </span>
  );
}

/**
 * One held post in the review queue (docs/moderation.md#ai-review): what it is, who wrote it, why the check held it,
 * the text, and the actions. A care post says "May need support", explains that it is not a violation, and has no
 * "Block author".
 */
export function ReviewCard({
  item,
  busy,
  onAction,
}: Readonly<{
  item: HeldPost;
  busy: boolean;
  onAction: (item: HeldPost, action: ReviewAction) => void;
}>): ReactNode {
  const [confirmBlock, setConfirmBlock] = useState<boolean>(false);
  return (
    <li className="review-card" data-care={item.care}>
      <p className="review-head">
        <strong>{t(HELD_KIND_LABELS[item.kind])}</strong>
        <Context item={item} />
        <span className="muted">
          {" · "}
          <DateTime time={item.createdAt} />
        </span>
      </p>
      <p className={item.care ? "review-flag review-flag-care" : "review-flag"}>
        <Icon name={item.care ? "heart" : "shield-check"} size={16} />
        {t(HELD_FLAG_LABELS[item.flag])}
      </p>
      {item.care && <p className="review-care-note">{t("review.careNote")}</p>}
      <span className="person">
        <Avatar url={item.author.avatar} preset={item.author.avatarPreset} className="avatar-32" />
        <strong>
          <bdi>{item.author.name}</bdi>
        </strong>
      </span>
      <HeldText item={item} />
      {confirmBlock ? (
        <div className="review-actions">
          <p>{t("review.blockConfirm", { name: item.author.name })}</p>
          <button type="button" className="danger" disabled={busy} onClick={() => onAction(item, "block")}>
            <Icon name="reject" size={18} />
            {t("review.blockYes")}
          </button>
          <button type="button" disabled={busy} onClick={() => setConfirmBlock(false)}>
            {t("dialog.cancel")}
          </button>
        </div>
      ) : (
        <div className="review-actions">
          <button type="button" className="primary" disabled={busy} onClick={() => onAction(item, "approve")}>
            <Icon name="approve" size={18} />
            {t(item.care ? "review.publish" : "review.approve")}
          </button>
          <button type="button" disabled={busy} onClick={() => onAction(item, "remove")}>
            <Icon name="trash" size={18} />
            {t(item.care ? "review.dontPublish" : "review.remove")}
          </button>
          {!item.care && !item.page.official && (
            <button type="button" className="danger" disabled={busy} onClick={() => setConfirmBlock(true)}>
              <Icon name="reject" size={18} />
              {t("review.block")}
            </button>
          )}
        </div>
      )}
    </li>
  );
}
