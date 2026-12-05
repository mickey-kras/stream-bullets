import type { Locale } from "../i18n";
import { parseCommentMarkdown, type MarkdownBlock, type MarkdownInline } from "./comment-markdown";

// The detector of the language of text in Latin letters. Its data is large, so the module loads at the first
// use and not at the start of the Worker.
interface Detector {
  detect: (text: string) => { language: string; isReliable: () => boolean };
}
const LATIN: Readonly<Record<string, Locale>> = { de: "de", en: "en", es: "es", fr: "fr", pl: "pl", pt: "pt-BR" };
let detector: Detector | null = null;

/** Loads the language detector. Call it one time before `writtenIn` and `inLanguageOf`. */
export async function loadLanguageDetector(): Promise<void> {
  if (detector) return;
  const { eld } = await import("eld/extrasmall");
  eld.setLanguageSubset(Object.keys(LATIN));
  detector = eld;
}

// The site language of text in Latin letters. Null when the detector is not sure: short text, names, slang.
function latinLanguage(plain: string): Locale | null {
  const result = detector?.detect(plain);
  return result?.isReliable() ? (LATIN[result.language] ?? null) : null;
}

type Script = "cyrillic" | "latin" | "devanagari" | "kana" | "han";

const SCRIPTS: Readonly<Record<Script, RegExp>> = {
  cyrillic: /\p{Script=Cyrillic}/gu,
  latin: /\p{Script=Latin}/gu,
  devanagari: /\p{Script=Devanagari}/gu,
  kana: /[\p{Script=Hiragana}\p{Script=Katakana}]/gu,
  han: /\p{Script=Han}/gu,
};

// The scripts that a text in each site language can have. Japanese text can have only Han characters.
const LOCALE_SCRIPTS: Readonly<Record<Locale, readonly Script[]>> = {
  de: ["latin"],
  en: ["latin"],
  es: ["latin"],
  fr: ["latin"],
  hi: ["devanagari"],
  ja: ["kana", "han"],
  pl: ["latin"],
  "pt-BR": ["latin"],
  ru: ["cyrillic"],
  uk: ["cyrillic"],
  "zh-CN": ["han"],
};

// A link address without its scheme and percent-encoding, to compare it with the label of the link.
function address(link: string): string {
  const bare: string = link.replace(/^(?:https?:\/\/|mailto:)/u, "");
  try {
    return decodeURI(bare);
  } catch {
    return bare;
  }
}

// The text that a reader sees, with the parser of the comment renderer: no code, no code block, also one without
// a closing fence, and no link targets or bare links. The model must not change these parts.
function visibleText(text: string): string {
  const inline = (node: MarkdownInline): string => {
    if (node.kind === "text" || node.kind === "mention") return node.text;
    if (node.kind === "break") return "\n";
    if (node.kind === "code") return " ";
    const label: string = node.children.map(inline).join("");
    // A bare link, for example www.example.com/Миша, shows its own address. The model must not change it.
    if (node.kind === "link" && address(node.href).startsWith(address(label))) return " ";
    return label;
  };
  const block = (node: MarkdownBlock): string => {
    if (node.kind === "codeBlock") return " ";
    if (node.kind === "quote") return node.children.map(block).join("\n");
    if (node.kind === "list")
      return node.items.map((item: MarkdownBlock[]): string => item.map(block).join("\n")).join("\n");
    return node.children.map(inline).join("");
  };
  return parseCommentMarkdown(text)
    .map(block)
    .join("\n")
    .replaceAll(/https?:\/\/\S+/gu, " ");
}

// The script of most letters of the text. Null without letters.
function mainScript(plain: string): Script | null {
  const count = (script: Script): number => [...plain.matchAll(SCRIPTS[script])].length;
  // Japanese text has kana between its Han characters.
  if (count("kana") > 0 && count("kana") + count("han") > Math.max(count("latin"), count("cyrillic"))) return "kana";
  let main: Script | null = null;
  for (const script of ["cyrillic", "latin", "devanagari", "han"] as const)
    if (count(script) > (main ? count(main) : 0)) main = script;
  return main;
}

/**
 * The site languages that the text is written in, found without a model. Almost all Ukrainian text has one of
 * the letters і, ї, є and ґ, and Russian text has none. Cyrillic text with these letters and with letters of
 * only Russian can be the two. A statistical detector finds the language of text in Latin letters. The result
 * is empty when the language is not sure.
 */
export function writtenIn(text: string): readonly Locale[] {
  const plain: string = visibleText(text);
  const script: Script | null = mainScript(plain);
  if (script === "devanagari") return ["hi"];
  if (script === "kana") return ["ja"];
  if (script === "han") return ["zh-CN"];
  if (script === "latin") {
    const language: Locale | null = latinLanguage(plain);
    return language ? [language] : [];
  }
  if (script !== "cyrillic") return [];
  const russian: boolean = /[ыэъё]/iu.test(plain);
  const ukrainian: boolean = /[іїєґ]/iu.test(plain);
  if (!ukrainian) return ["ru"];
  return russian ? ["ru", "uk"] : ["uk"];
}

/**
 * Tells if a translation can be in the language of the reader. A model sometimes answers in a different
 * language. The text must have the script of the language. Text in Latin letters must not be in a different
 * site language, when the detector is sure. The `translated` part of the text, by default all of it, must have
 * no Cyrillic letters when the language has a different script. A part that the author already wrote in the
 * language of the reader stays as it is, also with a name in Cyrillic letters.
 */
export function inLanguageOf(locale: Locale, text: string, translated: string = text): boolean {
  const plain: string = visibleText(text);
  const script: Script | null = mainScript(plain);
  if (script === null) return true;
  if (!LOCALE_SCRIPTS[locale].includes(script)) return false;
  // The model sometimes keeps a name in Cyrillic letters, for example "Миша, ..." in a Polish translation.
  if (!LOCALE_SCRIPTS[locale].includes("cyrillic") && /\p{Script=Cyrillic}/u.test(visibleText(translated)))
    return false;
  if (script !== "latin") return true;
  const language: Locale | null = latinLanguage(plain);
  return language === null || language === locale;
}

// A handle on a different site, for example @Татьяна-з1о1э on YouTube. It is not a mention of an account, and a
// translation must keep it as the author wrote it.
const HANDLE = /@[\p{L}\p{N}_](?:[\p{L}\p{N}_.-]*[\p{L}\p{N}_])?/gu;

/** `translation` without the handles that it copies from `source`, for the `translated` part of `inLanguageOf`. */
export function withoutKeptHandles(source: string, translation: string): string {
  const handles = new Set<string>(source.match(HANDLE) ?? []);
  return translation.replaceAll(HANDLE, (handle: string): string => (handles.has(handle) ? " " : handle));
}

/** The languages of one text, with short Cyrillic text without a letter of only one language as both. */
function languagesOf(text: string): readonly Locale[] {
  const languages: readonly Locale[] = writtenIn(text);
  // A short Ukrainian text often has none of the letters і, ї, є and ґ. Without a letter of only Russian too, the
  // text can be in the two languages: only a reader of both sees it without a translation.
  if (languages.length === 1 && languages[0] === "ru" && !/[ыэъё]/iu.test(visibleText(text))) return ["ru", "uk"];
  return languages;
}

/** The one site language that the text is surely written in, for the label of its translation. Load the detector first. */
export function sourceLanguage(text: string): Locale | undefined {
  const languages: readonly Locale[] = languagesOf(text);
  return languages.length === 1 ? languages[0] : undefined;
}

/**
 * Tells if a reader who reads the languages `keep` sees the text in its original language. Each part counts on
 * its own: every language that a part is surely written in is in `keep`, and at least one part has a sure
 * language. A part in a different language keeps the translation of the whole item. Load the detector first.
 */
export function readsOriginal(keep: readonly Locale[], ...parts: readonly string[]): boolean {
  if (keep.length === 0) return false;
  const found: (readonly Locale[])[] = parts
    .filter((part: string): boolean => part.trim() !== "")
    .map(languagesOf)
    .filter((languages: readonly Locale[]): boolean => languages.length > 0);
  return (
    found.length > 0 &&
    found.every((languages: readonly Locale[]): boolean =>
      languages.every((language: Locale): boolean => keep.includes(language)),
    )
  );
}
