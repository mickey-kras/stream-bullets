import { describe, expect, it } from "vitest";
import {
  directTipTotals,
  directTipsSchema,
  feeCoverage,
  netMicros,
  type DirectTipTotals,
  type LedgerSums,
} from "../app/lib/direct-tips";

// The direct tips of a stream report: one total for each currency from the sums of the tip ledger (issue #1049).

function sums(kind: LedgerSums["kind"], currency: string, changes: Partial<LedgerSums> = {}): LedgerSums {
  return { kind, currency, entries: 1, amount: 1_000_000, withFee: 0, fees: 0, ...changes };
}

describe("the totals of each currency", (): void => {
  it("keeps each currency apart, sorted by its code, without a conversion", (): void => {
    const totals: DirectTipTotals[] = directTipTotals([
      sums("tip", "USD", { entries: 3, amount: 18_000_000, withFee: 2, fees: 750_000 }),
      sums("tip", "EUR", { entries: 2, amount: 9_500_000, withFee: 1, fees: 100_000 }),
      sums("refund", "USD", { entries: 1, amount: 5_000_000 }),
      sums("tip", "JPY", { entries: 1, amount: 500_000_000 }),
    ]);
    expect(totals).toEqual([
      {
        currency: "EUR",
        tips: 2,
        gross: 9_500_000,
        fees: 100_000,
        feesReported: 1,
        refunds: 0,
        refunded: 0,
        net: 9_400_000,
      },
      {
        currency: "JPY",
        tips: 1,
        gross: 500_000_000,
        fees: 0,
        feesReported: 0,
        refunds: 0,
        refunded: 0,
        net: 500_000_000,
      },
      {
        currency: "USD",
        tips: 3,
        gross: 18_000_000,
        fees: 750_000,
        feesReported: 2,
        refunds: 1,
        refunded: 5_000_000,
        net: 12_250_000,
      },
    ]);
    expect(directTipsSchema.parse(totals)).toEqual(totals);
  });

  it("takes the net as the tips minus the reported fees and the refunds, also below zero", (): void => {
    expect(netMicros(10_000_000, 500_000, 2_000_000)).toBe(7_500_000);
    const [totals] = directTipTotals([
      sums("tip", "USD", { entries: 1, amount: 5_000_000, withFee: 1, fees: 500_000 }),
      sums("refund", "USD", { entries: 1, amount: 5_000_000 }),
    ]);
    expect(totals.net).toBe(-500_000);
    expect(directTipsSchema.parse([totals])).toEqual([totals]);
  });

  it("adds a refund to the refunds of its own currency, also without a tip in that currency", (): void => {
    expect(directTipTotals([sums("refund", "GBP", { entries: 2, amount: 3_000_000 })])).toEqual([
      {
        currency: "GBP",
        tips: 0,
        gross: 0,
        fees: 0,
        feesReported: 0,
        refunds: 2,
        refunded: 3_000_000,
        net: -3_000_000,
      },
    ]);
    expect(directTipTotals([])).toEqual([]);
  });

  it("refuses a sum that is not a safe integer", (): void => {
    const big: number = Number.MAX_SAFE_INTEGER;
    expect(() => directTipTotals([sums("tip", "USD", { amount: big }), sums("tip", "USD", { amount: big })])).toThrow(
      RangeError,
    );
  });
});

describe("the fees", (): void => {
  it("tells whether all, some, or none of the tips have a reported fee", (): void => {
    expect(feeCoverage({ tips: 3, feesReported: 3 })).toBe("all");
    expect(feeCoverage({ tips: 3, feesReported: 2 })).toBe("some");
    expect(feeCoverage({ tips: 3, feesReported: 0 })).toBe("none");
    expect(feeCoverage({ tips: 0, feesReported: 0 })).toBe("none");
  });
});

describe("the schema of the totals", (): void => {
  const valid: DirectTipTotals = {
    currency: "USD",
    tips: 2,
    gross: 3_000_000,
    fees: 100_000,
    feesReported: 1,
    refunds: 0,
    refunded: 0,
    net: 2_900_000,
  };

  it("refuses totals whose net is not the formula, more fees than tips, and an order that is not sorted", (): void => {
    expect(directTipsSchema.safeParse([valid]).success).toBe(true);
    expect(directTipsSchema.safeParse([{ ...valid, net: 3_000_000 }]).success).toBe(false);
    expect(directTipsSchema.safeParse([{ ...valid, feesReported: 3 }]).success).toBe(false);
    expect(directTipsSchema.safeParse([{ ...valid, currency: "usd" }]).success).toBe(false);
    expect(directTipsSchema.safeParse([valid, { ...valid, currency: "EUR" }]).success).toBe(false);
    expect(directTipsSchema.safeParse([valid, valid]).success).toBe(false);
  });
});
