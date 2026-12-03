// The comments of an account in its data export (app/server/account.server.ts).

export interface CommentRow {
  row_cursor: number;
  id: string;
  entry_id: string;
  entry_title: string;
  handle: string;
  text: string;
  created_at: number;
  parent_id: string | null;
  removed_at: number | null;
  edited_at: number | null;
  revisions: string;
  answers: string;
}

/** One time range in which the streamer replied to the comment on stream. */
export interface AnswerExport {
  startedAt: string;
  // Null: the reply is in progress.
  endedAt: string | null;
  streamTitle: string | null;
  // One link for each platform where the stream was live, with the time codes of the range on that platform.
  links: { platform: string; url: string; offsetSeconds: number; endOffsetSeconds: number | null }[];
}

export interface CommentExport {
  id: string;
  entryId: string;
  entryTitle: string;
  streamerHandle: string;
  text: string;
  createdAt: string;
  parentId: string | null;
  // Deleted while it had replies: the text is gone and the thread shows "Comment removed".
  removed: boolean;
  editedAt: string | null;
  // The texts before each edit, oldest first. Kept for 90 days after the edit.
  earlierTexts: { text: string; writtenAt: string; editedAt: string }[];
  // Each time range in which the streamer replied to the comment on stream, oldest first, with the stream and the
  // time in it when known. Who started a range is the streamer's data, so it is not here.
  answeredOnStream: AnswerExport[];
}

/** One page of the comments of `?1`, after `?2`. `entryJoin` joins the entry `e` and the page `s` to `x`. */
export function commentsSql(entryJoin: string, page: string): string {
  return `SELECT x.rowid AS row_cursor,x.id,x.entry_id,e.title AS entry_title,s.handle,x.text,x.created_at,x.parent_id,
      x.removed_at,x.edited_at,
      (SELECT json_group_array(json_object('text',r.text,'writtenAt',r.written_at,'editedAt',r.edited_at))
        FROM (SELECT * FROM comment_revisions WHERE comment_id=x.id ORDER BY edited_at,id) r) AS revisions,
      (SELECT json_group_array(json(y.item)) FROM (SELECT json_object('startedAt',r.started_at,'endedAt',r.ended_at,
          'streamTitle',r.title,'links',json((SELECT json_group_array(json_object('platform',l.platform,'url',l.url,
            'offsetSeconds',l.offset_s,'endOffsetSeconds',l.end_offset_s))
            FROM (SELECT * FROM answer_range_links WHERE range_id=r.id ORDER BY platform) l))) AS item
        FROM answer_ranges r WHERE r.comment_id=x.id ORDER BY r.started_at,r.id) y) AS answers
    FROM entry_comments x ${entryJoin}
    WHERE x.author_id=?1 AND ${page}`;
}

function iso(value: number): string {
  return new Date(value).toISOString();
}

export function commentExport(row: CommentRow): CommentExport {
  return {
    id: row.id,
    entryId: row.entry_id,
    entryTitle: row.entry_title,
    streamerHandle: row.handle,
    text: row.text,
    createdAt: iso(row.created_at),
    parentId: row.parent_id,
    removed: row.removed_at !== null,
    editedAt: row.edited_at === null ? null : iso(row.edited_at),
    earlierTexts: (JSON.parse(row.revisions) as { text: string; writtenAt: number; editedAt: number }[]).map(
      (revision) => ({ text: revision.text, writtenAt: iso(revision.writtenAt), editedAt: iso(revision.editedAt) }),
    ),
    answeredOnStream: (
      JSON.parse(row.answers) as (Omit<AnswerExport, "startedAt" | "endedAt"> & {
        startedAt: number;
        endedAt: number | null;
      })[]
    ).map(
      (range): AnswerExport => ({
        ...range,
        startedAt: iso(range.startedAt),
        endedAt: range.endedAt === null ? null : iso(range.endedAt),
      }),
    ),
  };
}
