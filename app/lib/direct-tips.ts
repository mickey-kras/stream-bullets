import { z } from "zod";
import { TIP_ENTRY_KINDS } from "../../db/enums";

/**
 * The direct tips of a stream report (issue #1049, docs/stream-reports.md#direct-tips). The tip ledger is the source:
 * the server reads it each time that it serves a report. Thus a refund that arrives after the stream still shows.
 * Each currency has its own totals, and no currency converts. The totals are integers in micros of the currency.
 * This module is pure. It has totals only: no names and no messages of supporters.
 */

/** The sums of one kind of ledger entry in one currency, as the query of the server reads them. */
export interface LedgerSums {
  kind: (typeof TIP_ENTRY_KINDS)[number];
  currency: string;
  /** The number of entries. */
  entries: number;
  /** The sum of the amounts, in micros. */
  amount: number;
  /** The number of entries with a fee that the service reported. */
  withFee: number;
  /** The sum of the reported fees, in micros. An entry without a fee adds nothing. */
  fees: number;
}

/** The direct tips of one currency in a report. */
export interface DirectTipTotals {
  currency: string;
  /** The number of tips. */
  tips: number;
  /** The sum of the tips, in micros. */
  gross: number;
  /** The sum of the fees that the services reported for the tips, in micros. */
  fees: number;
  /** The number of tips with a reported fee. Ko-fi reports no fee, so its tips have none. */
  feesReported: number;
  /** The number of refunds of these tips, also refunds that arrived after the stream. */
  refunds: number;
  /** The sum of the refunds, in micros. */
  refunded: number;
  /** The tips minus the reported fees and the refunds, in micros. It can be below zero. */
  net: number;
}

/** Which tips of one currency have a fee that the service reported: all, some, or none. */
export type FeeCoverage = "all" | "some" | "none";

export function feeCoverage(totals: Pick<DirectTipTotals, "tips" | "feesReported">): FeeCoverage {
  if (totals.feesReported === 0) return "none";
  return totals.feesReported < totals.tips ? "some" : "all";
}

const currency = z.string().regex(/^[A-Z]{3}$/);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const ledgerSumsSchema: z.ZodType<LedgerSums> = z.object({
  kind: z.enum(TIP_ENTRY_KINDS),
  currency,
  entries: count,
  amount: count,
  withFee: count,
  fees: count,
});

/** A safe integer, or an error: a sum of micros never loses precision. */
function safe(value: number): number {
  if (!Number.isSafeInteger(value)) throw new RangeError(`Tip total is not a safe integer: ${value}`);
  return value;
}

/** The net amount of the tips of one currency: the tips minus the reported fees and the refunds. */
export function netMicros(gross: number, fees: number, refunded: number): number {
  return safe(gross - fees - refunded);
}

export const directTipTotalsSchema: z.ZodType<DirectTipTotals> = z
  .object({
    currency,
    tips: count,
    gross: count,
    fees: count,
    feesReported: count,
    refunds: count,
    refunded: count,
    net: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  })
  .refine((totals: DirectTipTotals): boolean => totals.feesReported <= totals.tips)
  .refine((totals: DirectTipTotals): boolean => totals.net === totals.gross - totals.fees - totals.refunded);

/** The direct tips of a report: one total for each currency, sorted by the currency code. */
export const directTipsSchema: z.ZodType<DirectTipTotals[]> = z
  .array(directTipTotalsSchema)
  .refine((list: DirectTipTotals[]): boolean =>
    list.every(
      (totals: DirectTipTotals, index: number): boolean => index === 0 || list[index - 1].currency < totals.currency,
    ),
  );

function empty(code: string): DirectTipTotals {
  return { currency: code, tips: 0, gross: 0, fees: 0, feesReported: 0, refunds: 0, refunded: 0, net: 0 };
}

/**
 * The totals of each currency from the sums of the ledger. A tip adds its amount and its reported fee. A refund adds
 * its amount to the refunds of its own currency. No amount converts to another currency.
 */
export function directTipTotals(sums: readonly LedgerSums[]): DirectTipTotals[] {
  const byCurrency = new Map<string, DirectTipTotals>();
  for (const sum of sums) {
    const totals: DirectTipTotals = byCurrency.get(sum.currency) ?? empty(sum.currency);
    if (sum.kind === "tip") {
      totals.tips = safe(totals.tips + sum.entries);
      totals.gross = safe(totals.gross + sum.amount);
      totals.fees = safe(totals.fees + sum.fees);
      totals.feesReported = safe(totals.feesReported + sum.withFee);
    } else {
      totals.refunds = safe(totals.refunds + sum.entries);
      totals.refunded = safe(totals.refunded + sum.amount);
    }
    byCurrency.set(sum.currency, totals);
  }
  return [...byCurrency.values()]
    .map(
      (totals: DirectTipTotals): DirectTipTotals => ({
        ...totals,
        net: netMicros(totals.gross, totals.fees, totals.refunded),
      }),
    )
    .sort((a: DirectTipTotals, b: DirectTipTotals): number => (a.currency < b.currency ? -1 : 1));
}
