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
  answered_at: number | null;
  answer_url: string | null;
  answer_title: string | null;
  answer_offset_s: number | null;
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
  // The streamer marked the comment as answered on stream, with the stream and the time in it when known. Who
  // marked it is the streamer's data, so it is not here.
  answeredOnStream: {
    markedAt: string;
    streamUrl: string | null;
    streamTitle: string | null;
    offsetSeconds: number | null;
  } | null;
}

/** One page of the comments of `?1`, after `?2`. `entryJoin` joins the entry `e` and the page `s` to `x`. */
export function commentsSql(entryJoin: string, page: string): string {
  return `SELECT x.rowid AS row_cursor,x.id,x.entry_id,e.title AS entry_title,s.handle,x.text,x.created_at,x.parent_id,
      x.removed_at,x.edited_at,
      (SELECT json_group_array(json_object('text',r.text,'writtenAt',r.written_at,'editedAt',r.edited_at))
        FROM (SELECT * FROM comment_revisions WHERE comment_id=x.id ORDER BY edited_at,id) r) AS revisions,
      a.marked_at AS answered_at,a.url AS answer_url,a.title AS answer_title,a.offset_s AS answer_offset_s
    FROM entry_comments x ${entryJoin} LEFT JOIN comment_answers a ON a.comment_id=x.id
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
    answeredOnStream:
      row.answered_at === null
        ? null
        : {
            markedAt: iso(row.answered_at),
            streamUrl: row.answer_url,
            streamTitle: row.answer_title,
            offsetSeconds: row.answer_offset_s,
          },
  };
}
