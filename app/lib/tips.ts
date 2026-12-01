import { z } from "zod";
import { TIP_ENTRY_KINDS, TIP_SERVICES } from "../../db/enums";
import { feedEventSchema, isSupport, type ActivityEvent, type ActivitySupport } from "./activity";

/**
 * Direct tips through a tip service (issue #1048, docs/tip-services.md). The service takes the payment and sends a
 * signed notification. The Worker keeps one ledger entry for each tip and sends one support event of the kind `tip`
 * to the ingest object of the page. This module is pure: the amounts, the IDs, and the event.
 */

export type TipService = (typeof TIP_SERVICES)[number];
export type TipEntryKind = (typeof TIP_ENTRY_KINDS)[number];

/** Brand names stay as they are in every language. */
export const TIP_SERVICE_NAMES: Readonly<Record<TipService, string>> = { kofi: "Ko-fi", bmc: "Buy Me a Coffee" };

/** A Ko-fi verification token or a Buy Me a Coffee signing secret: printable ASCII without spaces. */
export const TIP_SECRET: RegExp = /^[\x21-\x7e]{8,256}$/;

/** The state of the connection of a page to a tip service. It never has the key, its hash, or the secret. */
export interface TipConnectionView {
  /** The owner saved the secret of the service: the webhook can check notifications. */
  secretSaved: boolean;
  connectedAt: number;
  /** When the key or the secret last changed. */
  updatedAt: number;
}

/** One tip service in the owner API: `available` is false while the server cannot keep a secret. */
export interface TipServiceView {
  service: TipService;
  available: boolean;
  connection: TipConnectionView | null;
}

/** The webhook URL of a connection. The owner sees it one time, when the key is made. */
export function tipHookUrl(origin: string, service: TipService, key: string): string {
  return `${origin}/hooks/tips/${service}/${key}`;
}

/** The ID of a payment at the service: a Ko-fi `message_id` or a Buy Me a Coffee `data.id`. */
export const TIP_EXTERNAL_ID: RegExp = /^[\w.-]{1,64}$/;

/** The longest supporter name and message that the ledger and the event keep (activity.ts). */
export const TIP_NAME_LENGTH = 100;
export const TIP_MESSAGE_LENGTH = 500;

/** A decimal amount: digits, then at most 6 digits after the point. No sign, no exponent, no group separator. */
const DECIMAL: RegExp = /^(\d{1,16})(?:\.(\d{1,6}))?$/;

/**
 * A decimal amount in micros of its currency: 1 000 000 is one unit. The parse uses only the text and integer
 * arithmetic, never a floating-point product. A number from a JSON body is read as its shortest text, so `4.99`
 * stays `4.99`. Null for a value with more than 6 decimals, an exponent, a sign, or a value over
 * Number.MAX_SAFE_INTEGER micros. Zero is null too, unless `zero` allows it (for a fee).
 */
export function parseMicros(value: string | number, zero: boolean = false): number | null {
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  const match: RegExpExecArray | null = DECIMAL.exec(typeof value === "number" ? String(value) : value);
  if (match === null) return null;
  const micros: bigint = BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0"));
  if (micros > BigInt(Number.MAX_SAFE_INTEGER) || (micros === 0n && !zero)) return null;
  return Number(micros);
}

/** The delivery ID of the support event of a tip. It comes from the ledger key, so a second send has the same ID. */
export function tipDeliveryId(service: TipService, externalId: string): string {
  return `tip:${service}:${externalId}`;
}

/** What the ledger keeps of a tip, as the support event needs it. */
export interface TipFacts {
  service: TipService;
  externalId: string;
  /** Micros of `currency`. */
  amount: number;
  currency: string;
  supporterName: string | null;
  message: string | null;
  occurredAt: number;
  createdAt: number;
}

/**
 * The support event of a tip. A tip without a supporter name is anonymous. The event is received at the time of
 * the ledger entry, so each send of the same entry is the same event.
 */
export function tipSupport(tip: TipFacts): ActivitySupport {
  const deliveryId: string = tipDeliveryId(tip.service, tip.externalId);
  return {
    kind: "tip",
    id: `direct:${deliveryId}`,
    platform: "direct",
    deliveryId,
    // A supporter of a tip service has no identity of a platform: each tip is its own participant.
    sender: tip.supporterName === null ? null : { id: deliveryId, displayName: tip.supporterName },
    anonymous: tip.supporterName === null,
    amount: tip.amount,
    currency: tip.currency,
    ...(tip.message === null ? {} : { text: tip.message }),
    sentAt: tip.occurredAt,
    receivedAt: tip.createdAt,
    replay: false,
  };
}

const TIP_EVENT_ID: RegExp = new RegExp(String.raw`^direct:tip:(${TIP_SERVICES.join("|")}):[\w.-]{1,64}$`);

/** True for the live support event of a tip. */
function isTip(event: ActivityEvent): event is ActivitySupport {
  return isSupport(event) && event.kind === "tip" && !event.replay && TIP_EVENT_ID.test(event.id);
}

/**
 * The body of the object path `/tip`: one live tip event. Only the tip route of the Worker sends it
 * (app/server/tip-ledger.server.ts). The routes of the owner and of the dock never forward it.
 */
export const tipEventSchema: z.ZodType<ActivitySupport> = feedEventSchema.transform(
  (event: ActivityEvent, context: z.RefinementCtx): ActivitySupport => {
    if (isTip(event)) return event;
    context.addIssue({ code: "custom", message: "Not a tip" });
    return z.NEVER;
  },
);
