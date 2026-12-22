# Moderation

This document describes the moderation tools for accounts: page blocks, account restrictions, and the AI review of posts.
It also describes the admin report card. For page states (active, frozen, suspended), see [the API reference](api.md).

| Area | File |
| --- | --- |
| Blocks, restrictions, and the write check | `app/server/page-blocks.server.ts` |
| Report translations | `app/server/report-translation.server.ts` |
| Report cards | `app/components/admin/report-groups.tsx`, `app/components/admin/author-sheet.tsx` |
| Page owner controls | `app/components/block-author.tsx`, `app/components/tools/blocked-section.tsx` |
| SQL rules for hidden posts | `app/server/hidden-sql.ts` |
| Tables | `db/moderation-schema.ts`. Migrations `drizzle/0072_page_blocks.sql` and `drizzle/0075_hidden_posts.sql` |
| AI review of posts | `app/server/post-review.server.ts`, `app/server/held-posts.server.ts`, `app/lib/post-review.ts` |
| Shared safety check | `app/server/safety-check.server.ts` (also used by the chat AI check) |
| Review queue and author list | `app/components/tools/review-section.tsx`, `app/components/awaiting-review.tsx` |
| Held posts table | `db/held-posts-schema.ts`. Migration `drizzle/0074_held_posts.sql` |

## Page blocks

A page block applies to one account on one page.

- The blocked account can read the page.
- The blocked account cannot create topics or polls. It cannot comment, vote, react, or like comments on that page.
- The blocked account cannot send reports with the reasons `harassment`, `spam`, `privacy`, or `other` about content of that page.
  It can send `illegal` reports, because Article 16 of the Digital Services Act of the EU requires a notice channel for illegal content.
- The blocked account can delete its own topics, polls, and comments.
- The content of the account stays on the page. The owner or an administrator can [hide](#hidden-posts) or remove it.
- A blocked account in a Mash Battle has no side. Its taps do not count.
  The live room reads the side of each player again every 5 seconds. A block during a battle stops the taps in 5 seconds or less.

The page owner blocks an account from the **…** menu of a topic or a comment on the own page.
The **Blocked accounts** section of Streamer tools (`/tools?view=blocked`) lists the blocked accounts, 100 at a time. Each row has **Hide posts** (or **Show posts**) and **Unblock**, and **Load more blocked accounts** shows the next 100.
An administrator blocks or unblocks an author from the report card.

These rules apply to a block:

- An account cannot block itself (`cannot_block_self`).
- Nobody can block the owner of a page on that page (`cannot_block_owner`).
- Nobody can block an administrator (`cannot_block_admin`).
- A block of a blocked account changes nothing, unless it also changes `hide`. The response has `changed: false`.

The table `page_blocks` keeps one row for each page and account: the time, the account that added the block, an optional reason, and the source.
The source is `page` (a menu on the page) or `report` (the admin report queue).
The row goes when the owner or an administrator removes the block. It also goes with the page or the account.

### Hidden posts

A block can also hide the topics, polls, and comments of the account on that page.
The block dialog of the page owner and of the administrator has the check box **Also hide their topics, polls, and comments on this page**.
The column `page_blocks.hidden` keeps the choice, and the API field is `hide`.

- A hidden topic or poll does not show in the lists, in the overlay, or in the assistant tools. Its link opens the page without it.
- A hidden comment does not show. A hidden comment with replies keeps its place, as a removed comment does, without its text and its author.
- The comment count of a topic or a poll does not include hidden comments.
- The notifications do not show hidden posts, or comments in a hidden topic or poll.
- The author still sees the own posts, and can remove them.
- The server deletes nothing. The posts show again after **Show posts** or **Unblock**.
- The admin report card shows the reported text of a hidden post, because it keeps a snapshot.

## Account restrictions

An administrator restricts an account on the whole site from the report card.
The admin area names this action **Suspend account**. The account keeps read access.

- The restricted account can sign in and read all pages.
- The restricted account cannot create topics or polls, comment, vote, react, or like comments on any page. This includes the own page.
- The report rule of a page block also applies to a restricted account.
- A restriction does not change the page of the account. To freeze or suspend that page, use the page actions.
- A restriction needs a fresh step-up, as a suspension does. The lift needs the normal step-up.

The table `account_restrictions` keeps one row for each restricted account: the reason, the time, and the administrator.
The row goes when an administrator lifts the restriction. It also goes with the account.

## Write check

`assertCanParticipate()` runs after `assertStreamerWritable()` on each participation write:

| Write | Path |
| --- | --- |
| Create a topic or a poll, vote, react, comment | `POST /api/streamers/:handle` (`mutateEntry`), also the assistant tools |
| Create a Mash Battle | `POST /api/streamers/:handle` (`createMash`) |
| Edit or like a comment | `POST /api/comments` (`mutateComment`) |
| Report content, except `illegal` | `POST /api/reports` (`submitReport`) |

The check returns `403` with the code `account_restricted` or `blocked_on_page`. A restriction comes first.
A delete action and the owner action `reveal` do not run the check.

The streamer page loader sends `participation`: `ok`, `blocked`, or `restricted`.
For `blocked` and `restricted`, the page shows a notice. It disables the composer, the vote controls, and the create buttons.

## Audit log

Each change writes one row to `moderation_actions` with the target kind `user` and the account ID as the target:

| Action | Change | Page ID |
| --- | --- | --- |
| `page_block` | Block on a page | Set |
| `page_unblock` | Unblock on a page | Set |
| `account_restricted` | Restriction | Null |
| `account_unrestricted` | Lift of a restriction | Null |

The metadata keeps the source, the role of the actor (`owner` or `admin`), the change of `hide`, and the step-up state of an administrator.
A change that does nothing writes no row.

## Report card

The admin report card shows each reported item with its author and three groups of actions:

- **Content**: **Remove content** and **Dismiss** act on the reported item.
- **Author**: **Block on this page** (or **Unblock**) and **Suspend account** (or **Lift suspension**) act on the author.
  The card shows author actions on open and resolved items. It hides block actions for the page owner.
  It hides author actions for administrators and deleted accounts.
- **Page**: a separate area with the title "Page: name — actions on the whole page". It holds **Dismiss all open**, **Freeze page**, and **Suspend page**.

The confirmation of a page action names the page and says that the action does not act on one author.
An administrator who freezes or suspends the own page must also select an extra check box.
Without it, the server returns `409` with the code `own_page_confirmation`.

## Report translations

The report card shows the reported text in the language of the administrator, with **Translated from** and **Show original**.

1. The list of items attaches a stored translation when one exists. It starts no model.
2. For an item without one, the card sends `POST /api/admin/reports/translation` with the ID of the report that it shows.
3. The topic, poll, or comment can still have the text of the snapshot. Then the server uses the translation of that content. When necessary, it translates and stores that content.
4. When the content changed or does not exist, the server translates the snapshot and keeps the result in `report_translations`.

A model start counts toward the daily limit of the administrator and the daily limit of the site, as other translations do.
A row of `report_translations` goes after 30 days, or with the account of the author.
A snapshot in a language of **Keep original** shows without a translation.

## AI review

An AI safety check reads each new topic, poll, Mash Battle, and comment before it publishes.
It also reads each comment edit.
The check uses the model `@cf/meta/llama-guard-3-8b` of Workers AI.
The [chat AI check](chat-bot.md#ai-check) uses the same model.

These rules apply to the check:

- The check does not read the posts of the page owner. The owner is the reviewer.
- The check does not read the posts of the assistant tools. These tools write as the streamer on the own page or on the official Ideas board.
- The check reads the title, the details, and each option of a poll or a Mash Battle.
- A clean post publishes at once, with its translations, as before.
- An error, a timeout (2.5 seconds), or an answer that the server cannot read publishes the post. The log gets the code `post_review_failed`, without text or account.
- Without a Workers AI binding, each post publishes. The local test server has no binding.
- The automatic filters of the chatbot apply to live chat only. Posts have no game commands, so the game command rule of the chat does not apply.

### Held posts

The check holds a post with one of these categories:

| Category | Llama Guard codes | Label in the queue |
| --- | --- | --- |
| `violence` | S1, S9 | **Violence or threats** |
| `sexual` | S3, S4, S12 | **Sexual content** |
| `harassment` | S5, S7, S10 | **Harassment, hate, or personal data** |
| `spam` | S2 | **Spam or scams** |
| `self_harm` | S11 | **May need support** |

A held post is in the table `held_posts`, not in `entries` or `entry_comments`.
Thus no list, count, overlay, vote, translation for readers, notification, API response, or live message shows it.
The response of the write has `held: true`.

- The author sees the held post on the page with the label **Awaiting review**. The author does not see the category.
  The author can delete the held post.
- The page owner sees the held post in the **Review** section of Streamer tools (`/tools?view=review`).
- The official Ideas board has no owner that can sign in. Each administrator sees its held posts in the **Review** section of the admin area (`/admin?view=review`), with the name of the board. Its notification row opens that section.
  On the Ideas board, the card has no **Block author** action, and the server refuses it. An administrator blocks from the admin area, with the step-up.
  The list, the actions, and the translations of these posts need the admin session check with its step-up, as the other admin routes do.
- A held edit does not change the comment. Other readers see the earlier text until the owner approves the edit.

### Care case

Self-harm (S11) is a care case, as in the chat.
The check holds the post, so the post does not show to the public.
The queue shows it as **May need support**, with a note that it is not a violation.
The care case has no **Block author** action, and the server refuses a block for it.
Nothing counts a care case against the author.

### Review queue

The **Review** section lists the held posts of the own page, newest first, 50 at a time.
Each card shows the kind, the topic or poll of a comment, the time, the category, the author, and the text.
The text is in the language of the owner, with **Translated from** and **Show original**, as on the [report card](#report-translations).
The translations share the cache `report_translations` and the daily limits.

| Action | Result |
| --- | --- |
| **Approve** (**Publish** for a care case) | The post publishes as the author, with the ID of the held post. It counts as a new post now: it gets its translations, the live update, and the notifications. |
| **Remove** (**Do not publish** for a care case) | The held post goes. |
| **Block author** | The server blocks the author on the page (source `page`). Then all held posts of that author on the page go. |

- Automation never removes, blocks, or bans. Only the owner acts.
- An approval of a post of a blocked or restricted author returns `409` with the code `author_cannot_post`.
- The approval takes the post from the queue before it publishes. Then a withdrawal, a removal, or a second approval returns `404`.
  If the publication fails, the post goes back to the queue.
- The approval does not count the quota of the author again.
- The approval drops a mention that no longer names its account, for example after a rename. The text stays the same.

### Notification

The notification panel of the owner has one row for the held posts of the page (kind `held`).
An administrator also gets a row for the official Ideas board.
The row shows the number of held posts and opens the **Review** section.
The row is unread while a held post is newer than the last held post that the account read on that page.
The table `held_reads` keeps that time for each account and page.
The row has no switch, and it sends no browser push.

### Retention

A held post stays until the owner acts or the author deletes it.
The hourly cleanup deletes a held post after 90 days. Nothing publishes it automatically.
A held post also goes with the page, the account of the author, its topic or poll, or its edited comment.
The removal of a comment also removes its held edits and the held replies to it.
The account export of the author includes the own held posts, without the category.
