import { useState, type FormEvent, type ReactNode } from "react";
import { t } from "../../i18n";
import { copyText } from "../../lib/clipboard";
import { buildCalendar } from "../../server/ics";
import type { EventTopic, StreamEvent, StreamLink } from "../../types";
import { errorMessage, sendJson } from "../api";
import { shownEvent, TranslationControl, useOriginals } from "../page-translation";
import { DialogActions } from "../ui/dialog";
import { Icon } from "../ui/icon";
import { Sheet } from "../ui/sheet";
import { useToast } from "../ui/toast";
import { durationLabel, platformIcon, platformLabel, repeatLabel, statusWord, streamLinks, whenLine } from "./format";
import { PlatformLink, TopicChips } from "./schedule-feed";
import { ScheduleForm, type EventBody } from "./schedule-form";
import { deletedMessage, PublicationList, savedMessage, usePublications } from "./publishing";
import type { Publication, PublishPlatform } from "../../lib/schedule-publish";

export type EventStep = "view" | "edit" | "cancel" | "delete" | "replay";

export function downloadEvent(event: StreamEvent, name: string, pageUrl: string): void {
  const text = buildCalendar(
    name,
    [
      {
        id: event.id,
        title: event.title,
        notes: event.notes,
        startsAt: event.startsAt,
        durationMin: event.durationMin,
        url: event.url,
        cancelled: event.status === "cancelled",
        updatedAt: event.updatedAt,
        sequence: event.sequence,
      },
    ],
    { pageUrl },
  );
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([text], { type: "text/calendar" }));
  link.download = `${event.title.replaceAll(/[^\w-]+/g, "-").slice(0, 40) || "stream"}.ics`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function Facts({ event, zone, handle }: Readonly<{ event: StreamEvent; zone: string; handle: string }>): ReactNode {
  return (
    <>
      <div className="event-facts">
        <span className={`sched-status status-${event.status}`}>
          {event.status === "live" && <span className="live-pulse" aria-hidden="true" />}
          {statusWord(event.status)}
        </span>
        <p>
          <Icon name="schedule" size={18} />
          {whenLine(event, zone)}
        </p>
        <p>
          <Icon name="timer" size={18} />
          {durationLabel(event.durationMin)}
          {event.seriesId && ` · ${t("schedule.every", { days: repeatLabel(event.repeatDays) })}`}
        </p>
        {event.game && (
          <p data-game={event.game.id}>
            <Icon name="play" size={18} />
            {event.game.name}
          </p>
        )}
        {streamLinks(event).map((link: StreamLink) => (
          <p key={link.platform}>
            <Icon name={platformIcon[link.platform]} size={18} />
            <a className="text-link" href={link.url} target="_blank" rel="noopener noreferrer">
              {platformLabel[link.platform]} · {link.url.replace("https://", "")}
            </a>
          </p>
        ))}
      </div>
      {event.notes && <p className="event-notes">{event.notes}</p>}
      {event.topics.length > 0 && (
        <div className="field">
          <span className="field-label">{t("schedule.linkedTopics")}</span>
          <TopicChips topics={event.topics} handle={handle} />
        </div>
      )}
    </>
  );
}

function ViewStep({
  event,
  zone,
  handle,
  owner,
  onStep,
  onCalendar,
  onChanged,
}: Readonly<{
  event: StreamEvent;
  zone: string;
  handle: string;
  owner: boolean;
  onStep: (step: EventStep) => void;
  onCalendar: () => void;
  onChanged: (message: string) => Promise<void>;
}>): ReactNode {
  const toast = useToast();
  const ended = event.status === "ended";
  async function setHidden(hidden: boolean): Promise<void> {
    try {
      await sendJson("PATCH", `/api/events/${event.id}`, { action: hidden ? "hide" : "show" });
      await onChanged(t(hidden ? "schedule.hiddenDone" : "schedule.shownDone"));
    } catch (error: unknown) {
      toast(errorMessage(error));
    }
  }
  return (
    <>
      <Facts event={event} zone={zone} handle={handle} />
      <TranslationControl id={event.id} translated={Boolean(event.translation)} />
      <div className="sched-actions">
        {ended &&
          (event.vodUrl ? (
            <a className="button-link gold platform-link" href={event.vodUrl} target="_blank" rel="noopener noreferrer">
              <Icon name="play" size={18} />
              {t("schedule.watchReplay")}
            </a>
          ) : (
            <p className="muted">{t("schedule.noReplayLong")}</p>
          ))}
        {!ended && event.status !== "cancelled" && <PlatformLink event={event} />}
        {!ended && (
          <button type="button" onClick={onCalendar}>
            <Icon name="schedule" size={18} />
            {t("schedule.addToCalendar")}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            const url = `${location.origin}/@${handle}?view=schedule&event=${event.id}`;
            void copyText(url).then((copied: boolean) => toast(copied ? t("schedule.linkCopied") : url));
          }}
        >
          <Icon name="link" size={18} />
          {t("schedule.copyLink")}
        </button>
      </div>
      {owner && (
        <div className="owner-tools">
          <span className="eyebrow">{t("schedule.owner")}</span>
          {event.hidden && <p className="muted">{t("schedule.hiddenNote")}</p>}
          <PublicationList eventId={event.id} />
          <div className="sched-actions">
            <button type="button" onClick={() => onStep("edit")}>
              {t("common.edit")}
            </button>
            {!ended && event.status !== "cancelled" && (
              <button type="button" onClick={() => onStep("cancel")}>
                {t("schedule.cancelStream")}
              </button>
            )}
            <button type="button" onClick={() => void setHidden(!event.hidden)}>
              <Icon name={event.hidden ? "eye" : "eye-off"} size={18} />
              {t(event.hidden ? "schedule.showStream" : "schedule.hideStream")}
            </button>
            {ended && (
              <button type="button" onClick={() => onStep("replay")}>
                {event.vodUrl ? t("schedule.changeReplay") : t("schedule.addReplay")}
              </button>
            )}
            <button type="button" className="danger" onClick={() => onStep("delete")}>
              <Icon name="trash" size={18} />
              {t("common.delete")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function ConfirmStep({
  event,
  step,
  zone,
  onDone,
}: Readonly<{
  event: StreamEvent;
  step: "cancel" | "delete";
  zone: string;
  onDone: (message: string) => Promise<void>;
}>) {
  const [scope, setScope] = useState<"one" | "following">("one");
  const [error, setError] = useState<string>("");
  const [pending, setPending] = useState<boolean>(false);
  async function confirm(): Promise<void> {
    setPending(true);
    setError("");
    try {
      if (step === "cancel") {
        const result = await sendJson<{ publications?: Publication[] }>("PATCH", `/api/events/${event.id}`, {
          action: "cancel",
        });
        await onDone(savedMessage(t("schedule.cancelled"), result.publications));
      } else {
        const result = await sendJson<{ left: PublishPlatform[] }>("DELETE", `/api/events/${event.id}`, { scope });
        await onDone(deletedMessage(result.left));
      }
    } catch (error_: unknown) {
      setError(errorMessage(error_));
      setPending(false);
    }
  }
  return (
    <>
      <p>
        {step === "cancel"
          ? t("schedule.cancelBody", { title: event.title, day: whenLine(event, zone) })
          : t("schedule.deleteBody", { title: event.title })}
      </p>
      {step === "delete" && event.seriesId && (
        <fieldset className="poll-types">
          <legend>{t("schedule.form.applyTo")}</legend>
          {(["one", "following"] as const).map((value) => (
            <label key={value}>
              <input type="radio" name="delete-scope" checked={scope === value} onChange={() => setScope(value)} />
              <span>{t(value === "one" ? "schedule.form.thisStream" : "schedule.form.following")}</span>
            </label>
          ))}
        </fieldset>
      )}
      <p className="form-error" role="alert">
        {error}
      </p>
      <DialogActions cancelLabel={t("schedule.keepIt")}>
        <button type="button" className="danger" disabled={pending} onClick={() => void confirm()}>
          {step === "cancel" ? t("schedule.cancelStream") : t("schedule.deleteStream")}
        </button>
      </DialogActions>
    </>
  );
}

function ReplayStep({ event, onDone }: Readonly<{ event: StreamEvent; onDone: (message: string) => Promise<void> }>) {
  const [url, setUrl] = useState<string>(event.vodUrl ?? "");
  const [error, setError] = useState<string>("");
  async function save(formEvent: FormEvent<HTMLFormElement>): Promise<void> {
    formEvent.preventDefault();
    setError("");
    try {
      await sendJson("PATCH", `/api/events/${event.id}`, { action: "replay", vodUrl: url.trim() || null });
      await onDone(t("schedule.replaySaved"));
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    }
  }
  return (
    <form onSubmit={(formEvent) => void save(formEvent)}>
      <label>
        <span>{t("schedule.replayUrl")}</span>
        <input
          type="url"
          name="vod"
          pattern="https://.+"
          value={url}
          placeholder="https://twitch.tv/videos/…"
          onChange={(input) => setUrl(input.currentTarget.value)}
        />
      </label>
      <p className="muted">{t("schedule.replayHint")}</p>
      <p className="form-error" role="alert">
        {error}
      </p>
      <DialogActions>
        <button className="gold" type="submit">
          {t("schedule.saveReplay")}
        </button>
      </DialogActions>
    </form>
  );
}

/** The edit form, with the platforms that have the stream. */
function EditForm({
  event,
  zone,
  events,
  topics,
  owner,
  onSubmit,
}: Readonly<{
  event: StreamEvent;
  zone: string;
  events: StreamEvent[];
  topics: EventTopic[];
  owner: boolean;
  onSubmit: (body: EventBody) => Promise<void>;
}>): ReactNode {
  const [publications] = usePublications(owner ? event.id : "");
  return (
    <ScheduleForm
      formId="event-edit"
      event={event}
      zone={zone}
      events={events}
      topics={topics}
      published={publications
        .filter((item: Publication) => item.state === "published" || item.state === "failed")
        .filter((item: Publication) => item.url !== null)
        .map((item: Publication) => item.platform)}
      onSubmit={onSubmit}
    />
  );
}

export function EventDialog({
  event,
  step,
  zone,
  handle,
  name,
  owner,
  events,
  topics,
  onStep,
  onClose,
  onChanged,
}: Readonly<{
  event: StreamEvent | null;
  step: EventStep;
  zone: string;
  handle: string;
  name: string;
  owner: boolean;
  events: StreamEvent[];
  topics: EventTopic[];
  onStep: (step: EventStep) => void;
  onClose: () => void;
  onChanged: (message: string) => Promise<void>;
}>): ReactNode {
  const originals = useOriginals();
  if (!event) return null;
  // The reader gets the text in the language of the site. The owner edits the original text.
  const shown: StreamEvent = shownEvent(event, originals);
  const titles: Record<EventStep, string> = {
    view: shown.title,
    edit: t("schedule.editStream"),
    cancel: t("schedule.cancelTitle"),
    delete: t("schedule.deleteTitle"),
    replay: t("schedule.addReplay"),
  };
  async function saveEdit(body: EventBody): Promise<void> {
    if (!event) return;
    const result = await sendJson<{ publications?: Publication[] }>("PATCH", `/api/events/${event.id}`, {
      action: "edit",
      scope: "one",
      ...body,
    });
    await onChanged(savedMessage(t("schedule.saved"), result.publications));
  }
  return (
    <Sheet
      open
      onOpenChange={(open: boolean) => !open && onClose()}
      title={titles[step]}
      name="event"
      short={step === "cancel" || step === "delete" || step === "replay"}
      onBack={step === "view" ? undefined : () => onStep("view")}
    >
      {step === "view" && (
        <ViewStep
          event={shown}
          zone={zone}
          handle={handle}
          owner={owner}
          onStep={onStep}
          onCalendar={() => downloadEvent(shown, name, `${location.origin}/@${handle}`)}
          onChanged={onChanged}
        />
      )}
      {step === "edit" && (
        <EditForm event={event} zone={zone} events={events} topics={topics} owner={owner} onSubmit={saveEdit} />
      )}
      {(step === "cancel" || step === "delete") && (
        <ConfirmStep event={event} step={step} zone={zone} onDone={onChanged} />
      )}
      {step === "replay" && <ReplayStep event={event} onDone={onChanged} />}
    </Sheet>
  );
}
