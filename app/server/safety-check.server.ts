import { AI_CHECK_MODEL, flaggedCategory, type AiCheckSettings, type AiFlag } from "../lib/chat-ai-check";

/**
 * The shared AI safety check: Llama Guard 3 on Workers AI. The AI check of live chat (docs/chat-bot.md#ai-check) and
 * the AI review of posts (docs/moderation.md#ai-review) both use it. The log has a fixed code and the name of an
 * error, never the text or an account.
 */

/** What the model said about one text: a flag, nothing (null), or no usable answer (fail open). */
export type AiVerdict = AiFlag | null | "failed";

export interface SafetyCheck {
  /** The violation categories that can flag the text. The care flag always can. */
  categories: AiCheckSettings["categories"];
  /** The longest text that the model reads, in characters. */
  maxChars: number;
  /** The longest wait for the model. */
  timeoutMs: number;
  /** The fixed log code of a failure. */
  log: string;
}

/**
 * Asks the model about one text. It waits at most `check.timeoutMs`. A failure, a timeout or an answer that does not
 * parse is "failed", with a log line: the caller then lets the text through (fail open).
 */
export async function classifySafety(ai: Ai | undefined, text: string, check: SafetyCheck): Promise<AiVerdict> {
  if (!ai) return "failed";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve): void => {
    timer = setTimeout((): void => resolve("timeout"), check.timeoutMs);
  });
  try {
    const run: Promise<unknown> = ai.run(AI_CHECK_MODEL, {
      messages: [{ role: "user", content: text.slice(0, check.maxChars) }],
      max_tokens: 16,
      temperature: 0,
    } as never);
    const answer: unknown = await Promise.race([run, timeout]);
    if (answer === "timeout") {
      console.warn(check.log, { cause: "timeout" });
      return "failed";
    }
    const response: unknown =
      typeof answer === "object" && answer !== null ? (answer as { response?: unknown }).response : null;
    const verdict: AiVerdict = flaggedCategory(response, check);
    if (verdict === "failed") console.warn(check.log, { cause: "answer" });
    return verdict;
  } catch (error: unknown) {
    console.warn(check.log, { cause: error instanceof Error ? error.name : "unknown" });
    return "failed";
  } finally {
    clearTimeout(timer);
  }
}
