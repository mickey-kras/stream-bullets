import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// A bidirectional control character can make code read in a different order than it runs (CVE-2021-42574), and
// SonarQube reports each one as a security hotspot (text:S6389). Write one as an escape, such as "\u202E".
const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
const ROOT: string = fileURLToPath(new URL("..", import.meta.url));

/** Each literal bidirectional control character in the text, as `file:line:column U+XXXX`. */
function bidiCharacters(file: string, text: string): string[] {
  const found: string[] = [];
  text.split("\n").forEach((line: string, index: number): void => {
    for (const match of line.matchAll(BIDI)) {
      const code: string = (match[0].codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
      found.push(`${file}:${index + 1}:${match.index + 1} U+${code}`);
    }
  });
  return found;
}

describe("bidirectional control characters", (): void => {
  it("finds each one with its place", (): void => {
    expect(bidiCharacters("a.ts", "ok\nx = `\u202E${y}\u2066`")).toEqual(["a.ts:2:6 U+202E", "a.ts:2:11 U+2066"]);
    expect(bidiCharacters("a.ts", 'title: "\\u202E"')).toEqual([]);
  });

  it("no tracked text file holds one", (): void => {
    const files: string[] = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
      .split("\0")
      .filter(Boolean);
    expect(files.length).toBeGreaterThan(0);
    const found: string[] = [];
    for (const file of files) {
      const bytes: Buffer = readFileSync(join(ROOT, file));
      // Git takes a file with a NUL byte for binary. Its bytes are not text.
      if (!bytes.includes(0)) found.push(...bidiCharacters(file, bytes.toString("utf8")));
    }
    expect(found, "Write each bidirectional control character as an escape, such as \\u202E.").toEqual([]);
  });
});
