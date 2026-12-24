import { EntryTranslationControl } from "../entry-translation";
import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { t } from "../../i18n";
import type { Entry, Viewer } from "../../types";
import { TopicOnStreamLine } from "../comment-answer";
import { Avatar } from "../common";
import { DeleteButton } from "../discussion";
import { IdeaStatusControl } from "../ideas/idea-status-control";
import { IdeaCategoryTag, IdeaOutcome, IdeaStatus } from "../ideas/ideas";
import { BlockAuthorButton } from "../block-author";
import { ReportButton } from "../report";
import { TopicIcon, topicCategoryLabel } from "../topic-icon";
import { Icon } from "../ui/icon";
import { YoutubeEmbeds } from "../youtube-embeds";
import { textLinks } from "../../lib/youtube";
import { VoteButtons } from "./vote-buttons";

// Authors may delete ideas only under review. Owners/admins may delete; others report or see Reported.
export function EntryActions({
  entry,
  viewer,
  owner,
  moderator,
  writable,
  pending,
  onDelete,
  onBlocked,
}: Readonly<{
  entry: Entry;
  viewer: Viewer | null;
  owner: boolean;
  moderator: boolean;
  // Only admins may delete on moderated pages.
  writable: boolean;
  pending: boolean;
  onDelete: () => Promise<void>;
  onBlocked: () => void;
}>): ReactNode {
  // Track the reported entry while selection changes without remounting.
  const [reportedId, setReportedId] = useState<string | null>(null);
  if (!viewer) return null;
  let noun: "idea" | "topic" | "poll" = entry.kind === "topic" ? "topic" : "poll";
  if (entry.status) noun = "idea";
  const author = entry.authorId === viewer.id;
  const canDelete =
    moderator || (writable && (owner || (author && (entry.status === null || entry.status === "review"))));
  const isReported = entry.reported || reportedId === entry.id;
  if (!canDelete && author) return null;
  return (
    <div className="content-actions">
      {canDelete && <DeleteButton label={t(`entry.delete.${noun}`)} onDelete={onDelete} disabled={pending} />}
      {owner && !author && <BlockAuthorButton userId={entry.authorId} name={entry.author} onBlocked={onBlocked} />}
      {!author &&
        (isReported ? (
          <span className="reported-chip">
            <Icon name="flag" size={16} />
            {t("discussion.reported")}
          </span>
        ) : (
          <ReportButton
            targetKind="entry"
            targetId={entry.id}
            label={t(`entry.report.${noun}`)}
            description={t("entry.reportBody", { title: entry.title })}
            onReported={() => setReportedId(entry.id)}
          />
        ))}
    </div>
  );
}

export function EntryDetail({
  entry,
  viewer,
  owner,
  moderator,
  writable,
  pending,
  onBack,
  onDiscuss,
  onReact,
  onDelete,
  onBlocked,
  onStatusSaved,
  canParticipate = true,
}: Readonly<{
  entry: Entry;
  viewer: Viewer | null;
  owner: boolean;
  moderator: boolean;
  writable: boolean;
  // False when the viewer is blocked on the page or restricted: reactions are off.
  canParticipate?: boolean;
  pending: boolean;
  onBack: () => void;
  onDiscuss: () => void;
  onReact: (value: -1 | 0 | 1) => void;
  onDelete: () => Promise<void>;
  onBlocked: () => void;

  onStatusSaved: () => Promise<void>;
}>): ReactNode {
  const idea = entry.status !== null;
  const canVote = Boolean(viewer) && writable && canParticipate && !pending;
  return (
    <div className="topic-content">
      <button type="button" className="back" onClick={onBack}>
        <Icon name="chevron-left" size={16} />
        {t(idea ? "ideas.allIdeas" : "entry.allTopics")}
      </button>
      <div className="detail-top">
        {idea ? (
          <>
            <IdeaCategoryTag category={entry.category} />
            <IdeaStatus status={entry.status} />
          </>
        ) : (
          <>
            <span className="category">
              <TopicIcon category={entry.category} />
              {topicCategoryLabel(entry.category)}
            </span>
            <div className="detail-top-end">
              <Link className="text-link" to={`?view=topics&entry=${entry.id}`}>
                <Icon name="link" size={16} />
                {t("entry.topicLink")}
              </Link>
              <EntryActions
                entry={entry}
                viewer={viewer}
                owner={owner}
                moderator={moderator}
                writable={writable}
                pending={pending}
                onDelete={onDelete}
                onBlocked={onBlocked}
              />
            </div>
          </>
        )}
      </div>
      <h2 className="detail-title" tabIndex={-1}>
        {entry.title}
      </h2>
      <div className="author">
        <Avatar name={entry.author} url={entry.avatar} preset={entry.avatarPreset} />
        <span className="byline">
          {t(idea ? "entry.suggestedBy" : "entry.postedBy")} <strong>{entry.author}</strong>
        </span>
      </div>
      {entry.onStream && <TopicOnStreamLine onStream={entry.onStream} />}
      <p className="description">{entry.body}</p>
      <YoutubeEmbeds links={textLinks(entry.body)} />
      <EntryTranslationControl entry={entry} />
      <IdeaOutcome entry={entry} />
      <div className="detail-actions">
        <button type="button" className="open-discussion gold" onClick={onDiscuss}>
          <Icon name="comment" size={18} />
          {t("discussion.open")}
        </button>
        {idea && (
          <EntryActions
            entry={entry}
            viewer={viewer}
            owner={owner}
            moderator={moderator}
            writable={writable}
            pending={pending}
            onDelete={onDelete}
            onBlocked={onBlocked}
          />
        )}
      </div>
      <div className="votes">
        <VoteButtons
          reaction={entry.reaction}
          likes={entry.likes}
          dislikes={entry.dislikes}
          disabled={!canVote}
          onReact={onReact}
        />
      </div>
      {!viewer && <p className="muted">{t(idea ? "ideas.signInHint" : "entry.signInHint")}</p>}
      {idea && moderator && (
        <IdeaStatusControl key={`${entry.id}:${entry.status}`} entry={entry} onSaved={onStatusSaved} />
      )}
    </div>
  );
}
