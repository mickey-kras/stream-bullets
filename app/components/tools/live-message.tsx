import { useId, useState, type FormEvent, type ReactNode } from "react";
import { intlLocale, t, type MessageId } from "../../i18n";
import { onAnyOutput, type OverlayLayers } from "../../lib/overlay-layers";
import { MESSAGE_HIDE, MESSAGE_HIDE_PRESETS, shownMessage, validHideAfter } from "../../lib/overlay-message";
import type { OverlayMessageStyle, OverlayState } from "../../types";
import { MESSAGE_STYLES, OVERLAY_MESSAGE_MAX } from "../overlay/layer-properties";
import type { ControlAction } from "../overlay/use-overlay-state";
import { Icon } from "../ui/icon";
import { Select, type SelectOption } from "../ui/select";
import { LivePart, NotOnGrid, placed } from "./live-part";
import { elapsed } from "./live-topic-card";

/** The value of the list "Hide after" for a time that the owner types. Each other value is a number of seconds. */
const CUSTOM = "custom";

/** The units of a time that the owner types, in seconds, and their names. */
const UNITS: readonly (readonly [number, MessageId, Intl.NumberFormatOptions["unit"]])[] = [
  [1, "tools.live.message.hide.seconds", "second"],
  [60, "tools.live.message.hide.minutes", "minute"],
  [3600, "tools.live.message.hide.hours", "hour"],
];

/** A time in the largest unit that holds it in a whole number: 90 is 90 seconds, and 120 is 2 minutes. */
function inUnit(seconds: number): { amount: number; unit: number } {
  const unit: number = [3600, 60].find((size: number): boolean => seconds % size === 0) ?? 1;
  return { amount: seconds / unit, unit };
}

/** A time with the name of its unit in the language of the owner, such as "30 seconds". */
function timeText(seconds: number): string {
  const { amount, unit } = inUnit(seconds);
  const name = UNITS.find(([size]): boolean => size === unit)?.[2];
  return new Intl.NumberFormat(intlLocale(), { style: "unit", unit: name, unitDisplay: "long" }).format(amount);
}

/**
 * The seconds of a time that the owner typed, or null when the API does not take it: only a whole number from
 * MESSAGE_HIDE.min to MESSAGE_HIDE.max seconds. No value changes to a near valid value.
 */
export function typedSeconds(amount: string, unit: number): number | null {
  if (!/^\d{1,6}$/.test(amount.trim())) return null;
  const seconds: number = Number(amount.trim()) * unit;
  return seconds !== 0 && validHideAfter(seconds) ? seconds : null;
}

/** The setting "Hide after" as the owner edits it: a value of the list, and the typed time for `CUSTOM`. */
interface HideDraft {
  choice: string;
  amount: string;
  unit: number;
}

function hideDraft(saved: number): HideDraft {
  if (saved === 0 || MESSAGE_HIDE_PRESETS.includes(saved)) return { choice: String(saved), amount: "", unit: 1 };
  return { choice: CUSTOM, amount: String(inUnit(saved).amount), unit: inUnit(saved).unit };
}

/** The seconds of a draft: 0 for a banner that stays, and null for a typed time that the API does not take. */
function draftSeconds(draft: HideDraft): number | null {
  return draft.choice === CUSTOM ? typedSeconds(draft.amount, draft.unit) : Number(draft.choice);
}

/**
 * "Hide after": one setting, as a time of the list or a time that the owner types. A typed time that the API does
 * not take shows the limits as an error. The field changes no value.
 */
function HideAfter({
  draft,
  busy,
  onDraft,
}: Readonly<{ draft: HideDraft; busy: boolean; onDraft: (draft: HideDraft) => void }>): ReactNode {
  const hideId: string = useId();
  const amountId: string = useId();
  const unitId: string = useId();
  const rangeId: string = useId();
  const seconds: number | null = draftSeconds(draft);
  const invalid: boolean = draft.amount.trim() !== "" && seconds === null;
  const times: SelectOption[] = [
    { value: "0", label: t("tools.live.message.hide.stay") },
    ...MESSAGE_HIDE_PRESETS.map((value: number): SelectOption => ({ value: String(value), label: timeText(value) })),
    { value: CUSTOM, label: t("tools.live.message.hide.custom") },
  ];
  const limits = { min: timeText(MESSAGE_HIDE.min), max: timeText(MESSAGE_HIDE.max) };
  return (
    <>
      <div className="tl-field" data-live-message-hide={seconds ?? "invalid"}>
        <span className="field-label" id={hideId}>
          {t("tools.live.message.hide")}
        </span>
        <Select
          labelledBy={hideId}
          options={times}
          value={draft.choice}
          onValueChange={(choice: string) => onDraft({ ...draft, choice })}
          disabled={busy}
        />
      </div>
      {draft.choice === CUSTOM && (
        <div className="tl-field tl-custom" data-live-message-custom>
          <div className="tl-time">
            <label className="sr-only" htmlFor={amountId}>
              {t("tools.live.message.hide.amount")}
            </label>
            <input
              id={amountId}
              inputMode="numeric"
              autoComplete="off"
              value={draft.amount}
              readOnly={busy}
              aria-invalid={invalid}
              aria-describedby={rangeId}
              onChange={(event) => onDraft({ ...draft, amount: event.currentTarget.value })}
              data-live-message-amount
            />
            <span className="sr-only" id={unitId}>
              {t("tools.live.message.hide.unit")}
            </span>
            <Select
              labelledBy={unitId}
              options={UNITS.map(([size, id]): SelectOption => ({ value: String(size), label: t(id) }))}
              value={String(draft.unit)}
              onValueChange={(value: string) => onDraft({ ...draft, unit: Number(value) })}
              disabled={busy}
            />
          </div>
          {/* The limits. They are an error for a typed time that the API does not take. */}
          <p
            className={invalid ? "form-error" : "muted tl-note"}
            id={rangeId}
            role={invalid ? "alert" : undefined}
            data-live-message-range={invalid ? "invalid" : "hint"}
          >
            {t(invalid ? "tools.live.message.hide.invalid" : "tools.live.message.hide.range", limits)}
          </p>
        </div>
      )}
    </>
  );
}

/**
 * The message banner: its text, its style, the time after which it hides, and its place on air. The button saves
 * them and puts the banner on stream in one step. The text is a draft until then: viewers do not get it.
 *
 * "Hide after" is one setting: a time of the list, or a time that the owner types. A typed time that the API does
 * not take shows an error, and the button waits. The server keeps the end of the banner, and `now` is its clock:
 * after the end the banner is off stream, and the button shows it again for the same time.
 */
export function LiveMessage({
  state,
  now,
  busy,
  send,
  embedded,
}: Readonly<{
  state: OverlayState;
  /** Server time. */
  now: number;
  busy: boolean;
  send: (action: ControlAction) => Promise<boolean>;
  /** The part is in the details panel of the studio (see LivePart). */
  embedded?: boolean;
}>): ReactNode {
  const saved: number = state.messageHideAfter;
  const [text, setText] = useState<string>(state.message);
  const [style, setStyle] = useState<OverlayMessageStyle>(state.messageStyle);
  const [hide, setHide] = useState<HideDraft>(() => hideDraft(saved));
  const inputId: string = useId();
  const layers: OverlayLayers = state.layers;
  const layerOn: boolean = onAnyOutput(layers, "message");
  // On stream: the layer is, the banner has a text, and its time did not end.
  const onAir: boolean = layerOn && shownMessage(state, now) !== "";
  const ended: boolean = layerOn && state.message !== "" && !onAir;
  const hideAfter: number | null = draftSeconds(hide);
  const changed: boolean =
    text !== state.message || style !== state.messageStyle || (hideAfter !== null && hideAfter !== saved);

  async function show(): Promise<void> {
    if (hideAfter === null) return;
    // A banner whose time ended shows again only with a new message action: that starts its time again.
    if ((changed || ended) && !(await send({ action: "message", text, style, hideAfter }))) return;
    if (!layerOn) await send({ action: "layers", items: { message: { enabled: true } } });
  }
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void show();
  }
  return (
    <LivePart name="message" title={t("tools.live.message")} embedded={embedded}>
      <form className="tl-form tl-message" onSubmit={submit} noValidate>
        <div className="tl-field">
          <label className="field-label" htmlFor={inputId}>
            {t("overlay.messageLabel", { n: OVERLAY_MESSAGE_MAX })}
          </label>
          <input
            id={inputId}
            maxLength={OVERLAY_MESSAGE_MAX}
            value={text}
            placeholder={t("tools.live.message.empty")}
            // A save puts a new form here. No edit during the save, so the new form does not drop one.
            readOnly={busy}
            onChange={(event) => setText(event.currentTarget.value)}
            data-live-message
          />
        </div>
        <div className="tl-pair">
          <fieldset className="tl-field ov-seg-field">
            <legend className="field-label">{t("overlay.messageStyle")}</legend>
            <div className="seg">
              {MESSAGE_STYLES.map(([value, id]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={style === value}
                  disabled={busy}
                  onClick={() => setStyle(value)}
                >
                  {t(id)}
                </button>
              ))}
            </div>
          </fieldset>
          <HideAfter draft={hide} busy={busy} onDraft={setHide} />
        </div>
        {placed(layers, "message") ? (
          <div className="tl-actions tl-air-row" data-live-message-state={onAir ? "on" : "off"}>
            <span className="tl-state" data-on-air={onAir || undefined}>
              {t(onAir ? "tools.live.onAir" : "tools.live.offAir")}
            </span>
            {onAir && state.messageUntil > 0 && (
              <span className="muted tl-left" data-live-message-left>
                {t("tools.live.message.hidesIn", { time: elapsed(state.messageUntil - now) })}
              </span>
            )}
            {ended && (
              <span className="muted tl-left" data-live-message-ended>
                {t("tools.live.message.ended")}
              </span>
            )}
            <button
              type="submit"
              className="tl-action"
              disabled={busy || text.trim() === "" || hideAfter === null || (onAir && !changed)}
              data-live-message-show
            >
              <Icon name="megaphone" size={18} />
              {t(onAir ? "tools.live.message.update" : "tools.live.message.put")}
            </button>
            {onAir && (
              <button
                type="button"
                className="tl-action"
                disabled={busy}
                data-live-message-off
                onClick={() => void send({ action: "layers", items: { message: { enabled: false } } })}
              >
                <Icon name="stop" size={18} />
                {t("tools.live.takeOff")}
              </button>
            )}
          </div>
        ) : (
          <NotOnGrid layer="message" />
        )}
      </form>
    </LivePart>
  );
}
