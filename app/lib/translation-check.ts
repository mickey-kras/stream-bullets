// Checks on a machine translation of a comment. The translation must keep the Markdown structure, the code,
// the links and the mentions of the source. A translation that fails a check is not shown.

import { parseCommentMarkdown, type MarkdownBlock, type MarkdownInline } from "./comment-markdown";

export interface MentionRange {
  userId: string;
  start: number;
  end: number;
}

// The parsed comment without its text: the blocks, the marks, the line breaks, the code and the link addresses.
function inlineShape(nodes: readonly MarkdownInline[]): unknown[] {
  return nodes.flatMap((node: MarkdownInline): unknown[] => {
    if (node.kind === "text" || node.kind === "mention") return [];
    // A line break in a paragraph is not structure. The model joins lines that the author divided by hand.
    if (node.kind === "break") return [];
    if (node.kind === "code") return [{ code: node.text }];
    if (node.kind === "link") return [{ link: node.href, children: inlineShape(node.children) }];
    return [{ mark: node.kind, children: inlineShape(node.children) }];
  });
}

function blockShape(blocks: readonly MarkdownBlock[]): unknown[] {
  return blocks.map((block: MarkdownBlock): unknown => {
    if (block.kind === "codeBlock") return { codeBlock: block.text };
    if (block.kind === "quote") return { quote: blockShape(block.children) };
    if (block.kind === "list") return { list: block.ordered, start: block.start, items: block.items.map(blockShape) };
    return { [block.kind]: inlineShape(block.children) };
  });
}

/**
 * Whether the top-level blocks `to` from index `j` match the blocks `from` from index `i`. A paragraph of `from` can
 * match several paragraphs in a row of `to` with the same marks, code and links: the model divides a long paragraph.
 */
function sameBlocks(from: readonly unknown[], to: readonly unknown[], i: number = 0, j: number = 0): boolean {
  if (i === from.length) return j === to.length;
  const block = from[i] as { paragraph?: unknown[] };
  if (!block.paragraph) return JSON.stringify(block) === JSON.stringify(to[j]) && sameBlocks(from, to, i + 1, j + 1);
  const shape: string = JSON.stringify(block.paragraph);
  const parts: unknown[] = [];
  for (let k: number = j; k < to.length; k += 1) {
    const next = to[k] as { paragraph?: unknown[] };
    if (!next.paragraph) return false;
    parts.push(...next.paragraph);
    if (JSON.stringify(parts) === shape && sameBlocks(from, to, i + 1, k + 1)) return true;
  }
  return false;
}

/**
 * Whether `translation` has the same structure as `source`. The comment renderer parses the two texts, so the
 * check reads each form of a mark, a code block and a link as the page shows it. A paragraph of the source can be
 * several paragraphs of the translation, but two paragraphs of the source stay two.
 */
export function keepsStructure(source: string, translation: string): boolean {
  return sameBlocks(blockShape(parseCommentMarkdown(source)), blockShape(parseCommentMarkdown(translation)));
}

/**
 * The mention ranges in `translation`. Each mention label of the source must be in the translation as the same
 * text. The labels are found in the order of the source. Null when a label is missing.
 */
export function moveMentions(
  source: string,
  mentions: readonly MentionRange[],
  translation: string,
): MentionRange[] | null {
  const ordered: MentionRange[] = [...mentions].sort((a: MentionRange, b: MentionRange): number => a.start - b.start);
  const moved: MentionRange[] = [];
  const taken: [number, number][] = [];
  for (const mention of ordered) {
    const label: string = source.slice(mention.start, mention.end);
    let from: number = 0;
    let found: number = -1;
    while (found === -1) {
      const at: number = translation.indexOf(label, from);
      if (at === -1) return null;
      const free: boolean = taken.every(
        ([start, end]: [number, number]): boolean => at >= end || at + label.length <= start,
      );
      if (free) found = at;
      else from = at + 1;
    }
    taken.push([found, found + label.length]);
    moved.push({ userId: mention.userId, start: found, end: found + label.length });
  }
  return moved;
}

/** The answer of the model: a line `ORIGINAL=<code>`, a line `---`, then the translation. Null when the form is wrong. */
export function readAnswer(answer: string): string | null {
  const match = /^ORIGINAL=[^\n]*\n---\n([\s\S]+)$/u.exec(answer.trim());
  return match ? match[1] : null;
}
