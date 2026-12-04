import { useEffect, useId, useState, type ReactNode } from "react";
import { t, type MessageId } from "../../i18n";
import { detached } from "../../lib/detached";
import {
  PUBLISH_PLATFORMS,
  type Game,
  type GameChoice,
  type Publication,
  type PublishFailure,
  type PublishPlatform,
  type PublishState,
  type PublishSettings,
} from "../../lib/schedule-publish";
import { errorMessage, postJson, requestJson } from "../api";
import { Icon } from "../ui/icon";
import { useToast } from "../ui/toast";

/** Publishing of a scheduled stream to the connected channels (docs/schedule-publishing.md). */

export interface PublishView {
  settings: PublishSettings;
  states: Record<PublishPlatform, PublishState>;
}

export const PUBLISH_NAMES: Readonly<Record<PublishPlatform, string>> = { twitch: "Twitch", youtube: "YouTube" };

const FAILURES: Readonly<Record<PublishFailure, MessageId>> = {
  reconnect: "schedule.publish.failure.reconnect",
  refused: "schedule.publish.failure.refused",
  rejected: "schedule.publish.failure.rejected",
  quota: "schedule.publish.failure.quota",
  gone: "schedule.publish.failure.gone",
  failed: "schedule.publish.failure.failed",
  unavailable: "schedule.publish.failure.unavailable",
};

/** The wait after the last key before the game list asks the server. */
const SEARCH_DELAY_MS = 350;

/** The publish settings and states of the own page. Null until they load, or when they do not load. */
export function usePublishView(): PublishView | null {
  const [view, setView] = useState<PublishView | null>(null);
  useEffect((): (() => void) => {
    let live = true;
    requestJson<PublishView>("/api/schedule/publishing")
      .then((value: PublishView): void => {
        if (live) setView(value);
      })
      .catch((): void => undefined);
    return (): void => {
      live = false;
    };
  }, []);
  return view;
}

/** The publications of one stream, for its owner. */
export function usePublications(eventId: string): [Publication[], (next: Publication[]) => void] {
  const [publications, setPublications] = useState<Publication[]>([]);
  useEffect((): (() => void) => {
    let live = true;
    requestJson<{ publications: Publication[] }>("/api/schedule/publications")
      .then((value): void => {
        if (live) setPublications(value.publications.filter((item: Publication) => item.eventId === eventId));
      })
      .catch((): void => undefined);
    return (): void => {
      live = false;
    };
  }, [eventId]);
  return [publications, setPublications];
}

function names(platforms: readonly PublishPlatform[]): string {
  return platforms.map((platform: PublishPlatform) => PUBLISH_NAMES[platform]).join(", ");
}

/** The toast after a save or a cancel: the message, and the platforms that did not get the change. */
export function savedMessage(done: string, publications: readonly Publication[] | undefined): string {
  const failed: PublishPlatform[] = (publications ?? [])
    .filter((item: Publication) => item.state === "failed")
    .map((item: Publication) => item.platform);
  return failed.length > 0 ? t("schedule.publish.notSynced", { message: done, platforms: names(failed) }) : done;
}

/** The toast after a delete: the platforms that still have the stream. */
export function deletedMessage(left: readonly PublishPlatform[]): string {
  return left.length > 0 ? t("schedule.publish.deletedLeft", { platforms: names(left) }) : t("schedule.deleted");
}

/** The game of the stream, from the Twitch categories. */
export function GameField({
  game,
  onChange,
}: Readonly<{ game: Game | null; onChange: (game: Game | null) => void }>): ReactNode {
  const id = useId();
  const [query, setQuery] = useState<string>("");
  const [choices, setChoices] = useState<GameChoice[] | null>(null);
  const [error, setError] = useState<string>("");

  useEffect((): (() => void) | undefined => {
    const wanted: string = query.trim();
    if (wanted.length === 0) {
      setChoices(null);
      return undefined;
    }
    let live = true;
    const timer = setTimeout((): void => {
      requestJson<{ games: GameChoice[] }>(`/api/schedule/games?${new URLSearchParams({ q: wanted })}`)
        .then((value): void => {
          if (!live) return;
          setChoices(value.games);
          setError("");
        })
        .catch((error_: unknown): void => {
          if (live) setError(errorMessage(error_));
        });
    }, SEARCH_DELAY_MS);
    return (): void => {
      live = false;
      clearTimeout(timer);
    };
  }, [query]);

  if (game)
    return (
      <div className="field">
        <span className="field-label">{t("schedule.form.game")}</span>
        <div className="game-choices">
          <span className="topic-chip" data-game={game.id}>
            {game.name}
            <button
              type="button"
              className="icon-button"
              aria-label={t("schedule.form.gameRemove", { game: game.name })}
              onClick={() => onChange(null)}
            >
              <Icon name="close" size={16} />
            </button>
          </span>
        </div>
      </div>
    );
  return (
    <div className="field">
      <label>
        <span>{t("schedule.form.game")}</span>
        <input
          type="search"
          name="game"
          maxLength={100}
          value={query}
          placeholder={t("schedule.form.gameSearch")}
          aria-controls={`${id}-games`}
          onChange={(input) => setQuery(input.currentTarget.value)}
        />
      </label>
      <ul id={`${id}-games`} className="game-choices" aria-live="polite">
        {choices?.map((choice: GameChoice) => (
          <li key={choice.id}>
            <button
              type="button"
              className="topic-chip"
              onClick={() => {
                onChange({ id: choice.id, name: choice.name });
                setQuery("");
              }}
            >
              {choice.cover && <img src={choice.cover} alt="" width={18} height={24} loading="lazy" />}
              {choice.name}
            </button>
          </li>
        ))}
        {choices?.length === 0 && <li className="muted">{t("schedule.form.gameNone")}</li>}
      </ul>
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}

/**
 * The platforms that get the stream on this save. A platform that has the stream already gets each save, so it
 * shows as checked and fixed. Only a single stream can be published.
 */
export function PublishFields({
  view,
  single,
  published,
  selected,
  onChange,
}: Readonly<{
  view: PublishView | null;
  single: boolean;
  published: readonly PublishPlatform[];
  selected: readonly PublishPlatform[];
  onChange: (platforms: PublishPlatform[]) => void;
}>): ReactNode {
  if (!view) return null;
  const shown: PublishPlatform[] = PUBLISH_PLATFORMS.filter(
    (platform: PublishPlatform) => view.states[platform] !== "off" || published.includes(platform),
  );
  if (shown.length === 0) return null;
  return (
    <fieldset className="publish-field" data-publish>
      <legend>{t("schedule.publish.title")}</legend>
      {single ? (
        shown.map((platform: PublishPlatform) => {
          const fixed: boolean = published.includes(platform);
          const reconnect: boolean = !fixed && view.states[platform] === "reconnect";
          return (
            <div key={platform}>
              <label className="choice">
                <input
                  type="checkbox"
                  name={`publish-${platform}`}
                  checked={fixed || selected.includes(platform)}
                  disabled={fixed || reconnect}
                  onChange={(input) =>
                    onChange(
                      input.currentTarget.checked
                        ? [...selected, platform]
                        : selected.filter((value: PublishPlatform) => value !== platform),
                    )
                  }
                />
                <span>{PUBLISH_NAMES[platform]}</span>
              </label>
              {reconnect && (
                <p className="muted">{t("schedule.publish.reconnect", { platform: PUBLISH_NAMES[platform] })}</p>
              )}
            </div>
          );
        })
      ) : (
        <p className="muted">{t("schedule.publish.single")}</p>
      )}
    </fieldset>
  );
}

const STATES: Readonly<Record<Publication["state"], MessageId>> = {
  published: "schedule.publish.state.published",
  cancelled: "schedule.publish.state.cancelled",
  failed: "schedule.publish.state.failed",
};

/** The state of the stream on each platform, with a retry after a failure. For the owner. */
export function PublicationList({ eventId }: Readonly<{ eventId: string }>): ReactNode {
  const toast = useToast();
  const [publications, setPublications] = usePublications(eventId);
  const [pending, setPending] = useState<PublishPlatform | null>(null);
  if (publications.length === 0) return null;

  async function retry(platform: PublishPlatform): Promise<void> {
    setPending(platform);
    try {
      const result = await postJson<{ publications: Publication[] }>(`/api/events/${eventId}/publish`, {
        platforms: [platform],
      });
      setPublications(result.publications);
      const after: Publication | undefined = result.publications.find(
        (item: Publication) => item.platform === platform,
      );
      toast(after?.state === "failed" ? t(FAILURES[after.failure ?? "failed"]) : t("schedule.publish.retried"));
    } catch (error: unknown) {
      toast(errorMessage(error), { tone: "error" });
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="field" data-publications>
      <span className="field-label">{t("schedule.publish.heading")}</span>
      <ul className="publication-list">
        {publications.map((item: Publication) => (
          <li key={item.platform} data-publication={item.platform} data-state={item.state}>
            <strong>{PUBLISH_NAMES[item.platform]}</strong> · {t(STATES[item.state])}
            {item.failure && <p className="muted">{t(FAILURES[item.failure])}</p>}
            <div className="sched-actions">
              {item.url && item.state === "published" && (
                <a className="text-link" href={item.url} target="_blank" rel="noopener noreferrer">
                  <Icon name="external" size={16} />
                  {t("schedule.publish.open", { platform: PUBLISH_NAMES[item.platform] })}
                </a>
              )}
              {item.studioUrl && item.state === "published" && (
                <a className="text-link" href={item.studioUrl} target="_blank" rel="noopener noreferrer">
                  <Icon name="external" size={16} />
                  {t("schedule.publish.studio")}
                </a>
              )}
              {item.state === "failed" && (
                <button
                  type="button"
                  className="small-button"
                  disabled={pending !== null}
                  onClick={() => detached(retry(item.platform))}
                >
                  <Icon name="sync" size={16} />
                  {t("schedule.publish.retry")}
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
