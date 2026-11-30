import { describe, expect, it } from "vitest";
import { TOPIC_CATEGORIES } from "../app/lib/ideas";
import { commentActionSchema, displayNameSchema, entryActionSchema } from "../app/server/validation";

const id = "00000000-0000-4000-8000-000000000000";

function topic(title: string, body = "Details for the stream."): boolean {
  return entryActionSchema.safeParse({ action: "create", kind: "topic", title, body, category: TOPIC_CATEGORIES[0] })
    .success;
}

function comment(text: string): boolean {
  return commentActionSchema.safeParse({ action: "edit", id, text, mentions: [] }).success;
}

describe("first-party text", (): void => {
  it("accepts the plain values each case below changes", (): void => {
    expect(topic("Vote here")).toBe(true);
    expect(comment("Vote here")).toBe(true);
    expect(displayNameSchema.safeParse("Vote here").success).toBe(true);
  });

  it("refuses bidi embeddings, overrides and isolates in titles, bodies, comments and names", (): void => {
    for (const control of ["\u202A", "\u202B", "\u202C", "\u202D", "\u202E", "\u2066", "\u2067", "\u2068", "\u2069"]) {
      const value = `Vote ${control}here`;
      expect(topic(value)).toBe(false);
      expect(topic("Title", value)).toBe(false);
      expect(comment(value)).toBe(false);
      expect(displayNameSchema.safeParse(value).success).toBe(false);
    }
  });

  it("refuses invisible spaces only in single-line values", (): void => {
    for (const space of ["\u200B", "\u2060", "\uFEFF"]) {
      expect(topic(`Same${space}title`)).toBe(false);
      expect(displayNameSchema.safeParse(`Same${space}name`).success).toBe(false);
      expect(comment(`Pasted${space}text`)).toBe(true);
    }
  });

  it("keeps emoji sequences, joiners and bidi marks that real text needs", (): void => {
    const values = [
      "Family 👨\u200D👩\u200D👧",
      "Flag 🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}",
      "क्\u200Cष",
      "שלום\u200F עולם",
      "مرحبا\u200E 2026",
    ];
    for (const value of values) {
      expect(topic(value)).toBe(true);
      expect(comment(value)).toBe(true);
      expect(displayNameSchema.safeParse(value).success).toBe(true);
    }
  });
});
