// SQL rules for the posts of an account that the page hides (docs/moderation.md#hidden-posts).

/** True when the page `streamer` hides the posts of the account `author`. Both are SQL expressions. */
export function hidesAuthor(streamer: string, author: string): string {
  return `EXISTS(SELECT 1 FROM page_blocks hb WHERE hb.streamer_id=${streamer} AND hb.user_id=${author} AND hb.hidden=1)`;
}

/** True for an entry that its page hides. `entry` is the entries alias. */
export function hiddenEntry(entry = "entries"): string {
  return hidesAuthor(`${entry}.streamer_id`, `${entry}.author_id`);
}

/** True for a comment that its page hides. `comment` is the entry_comments alias. */
export function hiddenComment(comment: string): string {
  return hidesAuthor(`(SELECT he.streamer_id FROM entries he WHERE he.id=${comment}.entry_id)`, `${comment}.author_id`);
}
