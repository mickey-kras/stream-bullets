# Stream reports

StreamBullets records each stream of a page as a stream session.
After a session ends, the owner gets a report of that session.
The report has the chat, the people, the poll votes, the topics, the support, and the direct tips of the session.

This document gives the rules of a session, the metrics, the estimate, the direct tips, the storage, and the CSV format.
The rules, the metrics, and the CSV format are pure modules. The recorder applies them in the ingest object.
The owner reads the reports in the **Reports** section of Streamer tools.

| Part | File |
| --- | --- |
| Live signal and the event contract | `app/lib/activity.ts` |
| Session rules and their constants | `app/lib/stream-session.ts` |
| Summary, timeline, metrics, and estimate | `app/lib/stream-report.ts` |
| Direct tips | `app/lib/direct-tips.ts`, the query in `app/server/stream-reports.server.ts` |
| CSV format | `app/lib/session-csv.ts` |
| Recorder | `app/server/session-host.ts`, `app/server/session-sql.ts`, `app/server/session-store.server.ts` |
| Hourly jobs | `app/server/stream-report-jobs.server.ts` |
| API, export, and forget | `app/server/stream-reports.server.ts`, `app/server/api/stream-reports.ts` |
| Reports section | `app/lib/stream-report-view.ts`, `app/components/tools/reports-section.tsx`, `app/components/tools/report-body.tsx` |
| PDF | `app/routes/report-print.tsx`, `app/components/tools/reports.css` |
| Tables | `db/stream-sessions-schema.ts`, migrations `0052` and `0053`. The tip ledger: `db/tip-schema.ts`, migration `0060` |

## Current values

The owner did not decide these values yet. One constant holds each value.
Thus a decision changes one line. The table gives the current values.

| Constant | Current value | Meaning |
| --- | --- | --- |
| `STREAM_REPORT_RETENTION_DAYS` | 365 | A report stays for 365 days after the end of its session. |
| `ESTIMATE_METHOD` | `page_hmac_keys` | The estimate uses one HMAC key for each person of each page. |
| `PEOPLE_LOOKBACK_DAYS` | Twitch 90, YouTube 30, Kick 90 | The estimate looks back this number of days. |
| `REPORT_FORMATS` | `csv`, `pdf` | A report downloads as CSV. The browser saves the print page of a report as PDF. See [PDF](#pdf). |
| `SCHEDULE_ONLY_REPORTS` | `with_activity` | A scheduled stream without a session gets a report only with activity. |

For `SCHEDULE_ONLY_REPORTS`, activity is one poll vote, one featured topic, or one event at a minimum.

## Live signals

A live signal tells that a channel is live or that it stopped. Its kind is `stream`.

| Field | Meaning |
| --- | --- |
| `platform` | The channel: `twitch`, `youtube`, or `kick` |
| `live` | `true` when the stream is live, `false` when it stopped |
| `startedAt` | Optional. The start time that the provider gives |
| `title` | Optional. The stream title, a maximum of 140 characters. Treat it as text from a stranger. |
| `receivedAt` | The time when the server received the signal |

A live signal is for the server only. It is not an `ActivityEvent`.
The type `IngestEvent` holds the feed events and the live signals.
`feedEvents` removes the live signals before the store and the sockets.
Thus no socket, no snapshot, and no store of chat or support gets a live signal.

A consumer refuses an event message of the `stream` kind. In a snapshot, it ignores the event.

### Sources of the live signals

| Platform | Source | `startedAt` | `title` |
| --- | --- | --- | --- |
| Twitch | The EventSub types `stream.online` and `stream.offline` | `started_at` of `stream.online` | None |
| Kick | The webhook event `livestream.status.updated` | `started_at` | `title` |
| YouTube | The poll of the live chat | None | None |

[Channel connections](channel-connections.md#live-subscriptions) gives the subscriptions and the payload rules.
These subscriptions are optional. A channel without them gives no live signals.

The YouTube poll reads the active broadcast. An active broadcast with a live chat gives `live: true`.
A poll that finds no such broadcast gives `live: false`. A chat that goes offline or stops gives no signal.
The next poll reads the broadcast again.

The poll sends a signal only when the live state changes, not for each poll. A reconnect keeps the live state.
The poll runs only while a consumer listens. At other times, YouTube gives no live signal.

A provider can send a signal again, for example a copy from another Kick app. The recorder must accept a repeated signal.

Instagram gives no live signals, and the recorder ignores its comments. An Instagram live video makes no session
and no report. `SESSION_PLATFORMS` in `app/lib/stream-session.ts` lists the platforms of a session.

### Signals in the ingest object

The `ChannelIngest` object parses each signal with the event contract. Then `ingest` removes the live signals first.
Only the recorder gets a live signal. No socket, no snapshot, no support table, no alert, and no goal gets one.

## Session rules

`sessionStep(state, signal, now)` applies the rules. It gives the next state and the effects.
The server stores the state. `sessionStateSchema` validates it.

The reducer reads these signals:

| Signal | Meaning |
| --- | --- |
| `online` | A channel is live. It can have the start time and the title of the provider. |
| `offline` | A channel stopped. |
| `activity` | The page accepted chat or support from a channel. |
| `status` | The connection of a channel has an interruption, or the interruption ended. |
| `scheduleLive` | The live stream of the schedule, or none. |
| `checked` | The answer to a `check` effect: live, offline, or unknown. |
| `tick` | The alarm of the server. |

The reducer gives these effects:

| Effect | The server must |
| --- | --- |
| `open` | Record the start of a session. |
| `close` | Record the end of a session, with its live intervals. |
| `gapStart` | Record the start of a gap of one channel. |
| `gapEnd` | Record the end of that gap. Each `gapStart` gets one `gapEnd`. |
| `check` | Ask the provider if the channel is still live. Send the answer as `checked`. |

The rules use these constants:

| Constant | Value |
| --- | --- |
| `GRACE_MS` | 10 minutes |
| `SILENCE_GAP_MS` | 10 minutes |
| `SILENCE_CHECK_MS` | 30 minutes |
| `MAX_SILENCE_MS` | 3 hours |
| `MAX_SESSION_MS` | 24 hours |
| `BUCKET_MS` | 5 minutes |
| `PROVIDER_START_WINDOW_MS` | 15 minutes |

These are the rules:

1. R1: An `online` signal opens a session. If the start time of the provider is a maximum of 15 minutes old, the session starts at that time.
   Else the session starts at the signal.
2. R2: In a simulcast, each live channel adds a live interval to the same session.
3. R3: An `offline` signal starts the grace time of 10 minutes. Chat and support in the grace time do not count.
4. R4: If the channel is live again in the grace time, the session continues. The channel gets an `offline` gap.
5. R5: After the grace time, the session ends at the last offline time. The end reason is `provider`.
6. R6: If no channel is live, chat or support during a live stream of the schedule opens a session.
   The session starts at the start of the scheduled stream. The start reason is `schedule`.
7. R7: The schedule holds that session open until the end of the scheduled stream.
   After the grace time, the session ends at that end. The end reason is `schedule`.
   If the owner ends the stream early, the session ends at that time.
8. R8: A scheduled stream without a session can get a report from D1 only. The hourly job makes it.
9. R9: A live channel without a word from the provider for 30 minutes gets a `check`.
   If the provider says offline, the channel ends at its last activity.
   If the provider says live, the channel stays live. The silence count starts again.
   After 3 hours without a word, the channel ends at its last activity. The end reason is `silence`.
   An hourly job closes a session that nothing closed. Its end reason is `lost`.
10. R10: A session ends after 24 hours. The end reason is `limit`.
    A channel that is still live continues in a new session that starts at the limit. Its open gap continues too.
    A channel with an `outage` or `unwatched` gap continues only after a word from the provider in the last 3 hours.
    Thus a connection that stays down does not start a new session each day.
11. R11: A gap records a time without data. The table below gives the reasons.

| Gap reason | Cause |
| --- | --- |
| `offline` | The channel stopped and was live again in the grace time. |
| `outage` | The connection had an error, needed a new authorization, or disconnected. |
| `silence` | A live channel had no chat or support for 10 minutes. |
| `unwatched` | No consumer read the channel. The server reads YouTube only while a page listens. |

During an outage or an unwatched time, the channel gets no silence gap.
The 3 hours of silence do not end the channel during that time. The checks continue.
Thus a provider error does not end a session. The end of the interruption starts the silence count again.

A channel keeps a maximum of 48 live intervals in one session. A further interval joins the newest interval.

`sessionCounts(state, now)` tells if chat and support count now.
`nextWakeAt(state, now)` gives the next time that an alarm can change the state.
After a `tick` at a time, this next time is later than that time.
In the grace time before the limit of 24 hours, it is the end of the grace time, not the limit.

## Recorder

The `SessionHost` of the `ChannelIngest` object records the sessions of its page.
It gives these inputs to `sessionStep`:

| Input | Signal |
| --- | --- |
| A live signal | `online` or `offline` |
| Live chat or support that the page accepted | `activity` |
| A status event of a connection | `status`: `error`, `needs_reauth`, and `disconnected` are an `outage` |
| No consumer listens to YouTube, read each time that a socket opens or closes | `status`: `unwatched` |
| The live stream of the schedule, read a maximum of one time in 5 minutes | `scheduleLive` |
| The answer to a `check` | `checked` |
| The alarm of the object | `tick` |

A `check` asks the provider if the channel is live:

| Platform | Answer |
| --- | --- |
| Twitch | Get Streams with the app token |
| YouTube | The live state of the poll. While no consumer listens, the answer is unknown. |
| Kick | Unknown. The recorder does not use a Kick API for this check. |

### Counts

The recorder counts in the tables of the object. Thus a chat message causes no D1 write.
These tables hold the open session only. The end of a session clears them.

| Table | Content |
| --- | --- |
| `session_counts` | The chat messages, the removed messages, and the anonymous support of each platform |
| `session_buckets` | The chat and the support of each platform in each 5-minute bucket |
| `session_support` | The events and the sums of each support kind and currency |
| `session_support_ids` | The event IDs of the support that the session counted. An ID is of a delivery or of a YouTube message, not of a person. |
| `session_people` | One person key for each person in chat or with support |
| `session_gaps` | The gaps of each platform |

These rules apply:

- Chat and support count only while `sessionCounts` is true. Thus the grace time does not count.
- A chat message that is not live does not count. A replay does not count.
- Only the support kinds in `PLATFORM_SUPPORT` count. Thus a direct tip and a topic credit do not count.
  The report reads the direct tips from the tip ledger. See [Direct tips](#direct-tips).
- A support event counts one time in a session. The recorder keeps the event IDs in `session_support_ids` until the session ends.
  Thus a YouTube page that comes again after a reconnect adds nothing.
- A support event that occurred before the start of the session does not count. The recorder compares the `sentAt` of the event.
  The first YouTube page after a connect can hold such an event. An event without `sentAt` counts: Twitch and Kick send none.
- A `delete` event counts as a removed message. The object sends the removal of one message one time.
  Thus a removal that comes again does not count again.
- An anonymous support event adds to a count only. It does not make a person key.
- If the admission drops chat or support of a platform, the report says "At least this many" for that platform.
- An `outage` or `unwatched` gap also makes the report say "At least this many".
- A report keeps the money of 16 currencies (`MAX_CURRENCIES`): the currencies with the most events.
  If a platform has more currencies, the report says "At least this many" for that platform.

### Person keys

A person key is the first 128 bits of HMAC-SHA256 of the page secret and `platform:userId`.
The page secret is 32 random bytes. It stays in the object, and no export has it.
The object stores no name, no platform user ID, and no message of a person.

At the end of a session, the recorder does these steps:

1. It counts the people of the session that the page saw in the look-back time.
2. It sets the time of each key of the session in `page_people` to the end of the session.
3. It deletes the keys that are older than the look-back time of their platform.
4. It deletes the oldest keys over `MAX_PAGE_PEOPLE`.

A disconnect deletes the keys of its platform. If the session is open, the report then has no estimate for that platform.

### Reports in D1

The recorder writes each report through `session_outbox`, a table of the object.
The outbox keeps the writes in their order. A write that fails stays in the outbox. The alarm tries it again after 1 minute. A delivery does not try it earlier.
After 1440 attempts that fail, the recorder deletes the write and logs `stream_session_write_dropped`.

| Write | When |
| --- | --- |
| The live report | When the session opens, then a maximum of one time in 5 minutes (`CHECKPOINT_MS`) |
| The final report | When the session ends |

A newer live report replaces an older live report that is not in D1 yet.
Each write can run again with the same result. A write does not change a session that ended.

When the report goes to D1, D1 adds the facts of the page in the time of the session:

- The poll votes, from `entry_votes.voted_at`. The votes of a choice poll and a yes-or-no poll count. The votes of a topic do not count.
- The featured topics and their authors, from `stream_features`. Each feature is a marker on the timeline.
- `support` is null for a connection that does not read support events.

The final report also writes `stream_session_polls` and `stream_session_topics`.
In a live report, an interval that did not end has the current time as its end.

## Hourly jobs

The hourly cron job `stream_reports` (`app/server/stream-report-jobs.server.ts`) runs these jobs.
Each job runs on its own. If a job fails, the others continue. The run logs `stream_report_<job>_failed` and fails after them.

| Job | What it does |
| --- | --- |
| `lost` | A live session without a write for 6 hours (`LOST_AFTER_MS`) ends at its last write. Its end reason is `lost`. |
| `schedule` | R8: a scheduled stream without a session gets a report from D1 only. |
| `retention` | It deletes the reports that ended more than 365 days ago. Their polls and topics go too. It also deletes old times of deleted reports. |

A live recorder writes a minimum of one time in each few minutes. Thus 6 hours without a write tells that the recorder lost the session.
The job keeps the counts of the last checkpoint. It also writes the polls and the topics of the session.

The time ranges of the replies on stream also use the session. The start and the end of a session start and end them.
A different hourly cron job, `answer_ranges`, ends the ranges that no session ended.
See [Replies on stream](api.md#replies-on-stream).

If the recorder writes again later, the write changes nothing: a write changes only a live session.
The polls and the topics change only with the end of the session row. Thus a late write does not change them.

A scheduled stream gets a report from the `schedule` job when all these conditions are true:

- Its status is not `cancelled`.
- It ended 1 hour (`SCHEDULE_REPORT_DELAY_MS`) to 2 days (`SCHEDULE_REPORT_WINDOW_MS`) ago.
  The wait lets a write of the recorder land first. In 2 days, the facts of the page are still in D1.
- No session of the page is in its time, and the owner deleted no report in its time. The job checks this again before each write.
  Thus of two scheduled streams that overlap, only the first gets a report.
- The page had activity in its time: a minimum of one poll vote or one featured topic.

The report starts at the start of the scheduled stream and ends at its end. Its start reason and its end reason are `schedule`.
It has the poll votes, the topics, and the markers of its time. It has no platform.

Each job reads a maximum of 100 sessions or scheduled streams in one run. Each query uses an index. A test checks the plan of each query.

### Expiry of person keys

The end of a session deletes the old person keys of the page.
A page without a new session does not end a session. Thus the object also sets its alarm to the expiry of the oldest key.
The alarm deletes each key that is older than the look-back time of its platform.

While a session is open, the alarm deletes no key. The session compares its people with the keys from its start.
The end of the session deletes the old keys.

## Metrics

Each platform of a session has these metrics:

| Metric | Unit | Count |
| --- | --- | --- |
| `chat_messages` | messages | The chat messages of the session. Messages in the grace time do not count. |
| `removed_messages` | messages | The messages that a moderator removed. Kick does not give this metric. |
| `people_in_chat` | people | The different people in chat. The maximum count is 100,000. |
| `first_time` | people | An estimate. See [Estimate](#estimate). |
| `returning` | people | An estimate. See [Estimate](#estimate). |
| `follows` | events | Follows |
| `subscriptions` | events | Subscriptions. A subscription counts as one event, and the months do not count. |
| `memberships` | events | Memberships. A membership counts as one event. |
| `gifts` | gifts | The gifts in each gift bundle |
| `raids` | events | Raids |
| `bits` | bits | Bits |
| `super_chats` | events | Super Chats. The amounts are on `money` rows. |
| `super_stickers` | events | Super Stickers. The amounts are on `money` rows. |
| `kicks` | kicks | KICKs |

The page itself has `poll_votes`, `topics_featured`, and `authors_credited`.

Support counts as the platform reported it. Each unit stays native: StreamBullets does not convert units.
Money has one sum for each currency. A replay never counts. A topic credit is not support.

`REPORT_CAPABILITIES` tells which metric each platform gives:

| Metric | Twitch | YouTube | Kick |
| --- | --- | --- | --- |
| `removed_messages` | Yes | Yes | No |
| `follows` | Yes | No | Yes |
| `subscriptions` | Yes | No | Yes |
| `memberships` | No | Yes | No |
| `gifts` | Yes | Yes | Yes |
| `raids` | Yes | No | No |
| `bits` | Yes | No | No |
| `super_chats` | No | Yes | No |
| `super_stickers` | No | Yes | No |
| `kicks` | No | No | Yes |

`removed_messages` comes from `PLATFORM_CAPABILITIES.delete`. The support metrics come from `PLATFORM_SUPPORT`.
Each platform gives the other metrics.

`metricCell(platform, metric, summary)` gives a value or a "Not available" cell.
A "Not available" cell has the platform and one of these reasons:

| Reason | Cause |
| --- | --- |
| `not_offered` | The API of the platform does not give the metric. |
| `not_in_session` | The channel was not live in the session. |
| `support_not_read` | The connection does not read support events. Reconnect the channel to give the permissions. |
| `no_history` | The page has no history of people for the channel, for example after a disconnect. |

A value can be lower than the true count. Causes are a limit, an admission limit, and a gap.
Then the report says "At least this many".

## Estimate

The report shows first-time and returning contributors as an estimate.

1. A contributor chatted, or supported with a sender, in the session.
2. Each person has one key for each page: HMAC-SHA256 of the page secret and `platform:userId`.
3. A returning contributor has a key that the page saw in a session that ended in the look-back time.
4. Each other contributor is first-time.

The look-back time is 90 days for Twitch and Kick, and 30 days for YouTube.
Before the history covers the full look-back time, the report says "History starts" and the date.
A person with two accounts counts as two people. Voters on the page and topic authors are not contributors.

## Direct tips

A direct tip comes from a tip service, not from a platform. [Tip services](tip-services.md) gives the services and the ledger.
The report reads the tip ledger (`tip_ledger`) each time that the server sends a report: to the section, the CSV, and the PDF page.
The report keeps no copy of the tips. Thus a later refund shows, and the totals always agree with the ledger.

These rules select the entries of a report:

1. If the `occurred_at` of a tip of the page is in the time of the report, the tip counts.
   The time starts at `started_at` and ends before `ended_at` of the report. The start counts. The end does not count.
   Thus a tip at the end of a report counts in the next report only, as a vote does.
2. The time of a live report ends at the time of the read. That time counts.
3. A refund counts when its tip counts. The refund has the service and the `external_id` of its tip. The time of the refund does not matter.
4. Thus a refund of a tip outside the time of the report does not count.

`directTipTotals` in `app/lib/direct-tips.ts` makes one total for each currency. The totals go in the order of the currency codes.

| Total | Content |
| --- | --- |
| `tips` | The number of tips |
| `gross` | The sum of the tips |
| `fees` | The sum of the fees that the services reported. A tip without a fee adds nothing. |
| `feesReported` | The number of tips with a reported fee |
| `refunds` | The number of refunds |
| `refunded` | The sum of the refunds, in the currency of each refund |
| `net` | `gross` minus `fees` minus `refunded`. It can be below zero. |

- Each amount is an integer in micros. The sums use integer arithmetic only.
- No amount converts to another currency.
- Of the version 1 services, only Buy Me a Coffee reports a fee. When some tips have no fee, the report says so.
- The services report no payouts and no disputes. Thus the report shows none. One line tells that the tip service pays out the tips and handles disputes.
- The report has totals only. The query reads no name and no message.
- The recorder does not count a direct tip. Thus the support of the platforms does not change.

One query reads the ledger for each report. It uses the index `tip_ledger_tips_idx` (migration `0060`): the page and the time of each tip.
Each refund is a lookup with the key of the ledger. A test checks the plan of the query.

The **Direct tips** part shows when the page has a tip service or a tip in the time of the report.
A page with a tip service and no tip in that time gets one line: "No direct tips in this stream."

## Storage

Migration `0052` adds the tables of the sessions. It also adds two facts that a report reads later.

| Table | Content |
| --- | --- |
| `stream_sessions` | One row for each session. The session object makes the ID. |
| `stream_session_polls` | The poll votes of each poll in a session. |
| `stream_session_topics` | Each topic of a session: the first feature and the number of features. |
| `stream_features` | One row for each feature of a topic on a page: the topic and the time. |

A `stream_sessions` row has these columns:

| Column | Content |
| --- | --- |
| `status` | `live` or `ended` |
| `started_at`, `started_by` | The start and its reason, from `SESSION_STARTS` |
| `ended_at`, `ended_by` | Null while the session is live. Then the end and its reason, from `SESSION_ENDS` |
| `event_id` | The stream of the schedule, or null. If the owner deletes the stream, the session stays. |
| `title` | Null, or a maximum of 140 characters |
| `summary` | The JSON of `sessionSummarySchema`, a maximum of 16,384 characters |
| `timeline` | The JSON of `sessionTimelineSchema`, a maximum of 98,304 characters |

If the owner deletes the page, the sessions and their rows go too.
If the owner deletes a topic or a poll, its rows go too. The session stays.

### Facts for a report

A report counts the poll votes and the featured topics of its session. Two facts give these counts:

- `entry_votes.voted_at` is the server time of the latest vote of a person on a poll.
  A new vote sets it. A changed vote sets it again.
  The votes from before migration `0052` have no time. A vote without a time does not count for a session.
- The overlay write that puts a topic on stream adds one `stream_features` row.
  The row is in the same D1 batch as the write. The write from Live, from the dock, and from a layout adds the row.
  The row does not need the alerts layer. A topic credit needs it.

`featuredTopic` tells if a write puts a topic on stream.
If the same topic stays on stream, the write adds no row.
The row goes in only if the write of the batch is the stored state: the new revision, the time, and the layers.
Thus a write that loses the compare-and-set adds no row.

The hourly job removes the facts in batches of 5000 rows:

| Fact | Retention |
| --- | --- |
| `stream_features` row | 3 days (`FEATURE_RETENTION_MS`) |
| `entry_votes.voted_at` | 7 days (`VOTE_TIME_RETENTION_MS`). The job sets the time to null. The vote stays. |

The data export of a voter has `votedAt` for each vote. It is an ISO 8601 time, or null.

## CSV

`sessionCsv(report)` makes the CSV file. It validates the report with `sessionReportSchema` first.

- The file is UTF-8. It starts with a byte order mark.
- The fields follow RFC 4180. Lines end with CRLF.
- A field with a comma, a quote, or a line break is in quotes. Each quote in it becomes two quotes.
- Each time is UTC in ISO 8601, for example `2026-11-28T18:00:00.000Z`.
- A field that starts with `=`, `+`, `-`, `@`, a tab, or a carriage return gets a leading apostrophe.
  Thus a spreadsheet does not run the field as a formula.

The CSV has the long format: one value on each row. It has these columns:

| Column | Content |
| --- | --- |
| `section` | `session`, `totals`, `contributors`, `support`, `direct_tips`, `timeline`, `live`, `gaps`, or `markers` |
| `platform` | `twitch`, `youtube`, `kick`, `page` for the page, or `all` for the session |
| `metric` | The stable English key of the metric, or the gap reason |
| `start` | The start of the time span |
| `end` | The end of the time span. It is empty while the session is live. |
| `value` | The value. It is empty when the value is not available. |
| `unit` | The unit, or the ISO 4217 code for money. In the `direct_tips` section, the ISO 4217 code of the row |
| `note` | "Not available" with the platform name, "At least this many", "Estimate", or "As reported by" the platform |

A money amount is a decimal of the native currency, for example `12.50`.
The `timeline` rows have 5-minute buckets of chat, support, and poll votes.
The `duration` row of the `session` section has the length of the session in minutes, rounded.
The section and the PDF page show the same length: `streamMinutes` in `app/lib/stream-report-view.ts` gives it to all three.

The `direct_tips` rows follow the counts of the page. Their platform is `page`.
Each currency has six rows, in the order of the currency codes:

| Metric | Value |
| --- | --- |
| `tip_count` | The number of tips |
| `tips` | The sum of the tips |
| `fees` | The sum of the reported fees. It is empty when the service reported no fee. The note tells when only some tips have a fee. |
| `refund_count` | The number of refunds, also the refunds after the stream |
| `refunds` | The sum of the refunds |
| `net` | The tips minus the reported fees and the refunds |

The `unit` of each of these rows is the currency code, also for the two counts. Thus a pivot table groups the rows by currency.
A net below zero starts with `-`. Thus it also gets the leading apostrophe.
A report without a **Direct tips** part has no `direct_tips` rows. The header and the other rows do not change.

## API

The owner of a page reads and deletes the reports of that page. [API reference](api.md#stream-reports) gives the endpoints.

- A read needs the session of the owner. A read from another site gets `403`.
- The list has a maximum of 50 reports, the newest first. `next` continues the list.
- One report has its summary, its timeline, the titles of its polls and topics, and its direct tips (`directTips`).
  `directTips` is null when the report has no **Direct tips** part.
- One report also has `violations`: the [violations this stream](#violations-this-stream). The CSV does not have them.
- The CSV endpoint gives the file of [CSV](#csv).
- The owner can delete one ended report, but not a live report: its recorder writes it again.
  The time of a deleted report stays in `stream_report_deletions` (migration `0053`), without its counts.
  Thus the `schedule` job does not make a report of a scheduled stream in that time again.
  A late write of the recorder does not write the report again: the recorder skips a session with a deleted time.
  The `retention` job deletes the time 3 days after the end of the report.

The data export of the owner has the reports of the page in `streamerPage.streamReports`.
Each report has its summary, its timeline, the votes of each poll, and the features of each topic.
The polls and the topics have their entry IDs. The export has no person key.

A viewer without an account can ask the operator to delete their data. The "Your rights" part of the privacy policy tells how.
The administrator then sends the handle of the page, the platform, and the platform user ID of the viewer.
The page object makes the key again from the ID and deletes it. It does not store the ID.

The counts of the reports stay. If a session is open, it then counts one person less. Its counts of that platform then say "At least this many".

## Reports section

The **Reports** section of Streamer tools (`/tools?view=reports`) shows one report at a time.
The owner picks the stream in a list, the newest first. A live stream shows its last checkpoint.

| Part | Content |
| --- | --- |
| Actions | **Download CSV**, **Download PDF**, and **Delete report**, at the end of the row of the stream list. The owner cannot download a PDF of a live report or delete it. |
| Audience | Chat messages with the count of each platform, people in chat, poll votes, topics featured, and the first-time and returning contributors. An ended report also shows the number of polls. A live report does not: the recorder writes the polls at the end of the session. |
| Direct tips | A table with one row for each currency: the tips, the fees, the refunds, and the net amount. See [Direct tips](#direct-tips). |
| Support | The support of each platform, its money in each currency, and the anonymous count |
| Polls and Topics | The polls with their votes, and the topics with the number of times on stream |
| Violations this stream | The messages that the AI check flagged in the time of the report. See [Violations this stream](#violations-this-stream). |
| Timeline | The start, each channel that goes live or stops, each gap, each topic on stream, and the end |

- Each action has an icon. The labels follow the width of the row, with container queries in `app/components/tools/reports.css`:
  1. A wide row shows the long labels.
  2. A row below `74rem` shows the short labels: "CSV", "PDF", and "Delete".
  3. A row below `54rem` shows the icons only. Below `30rem`, the stream list is under its label, on the row of the actions.
  4. With **Show older reports** in the row, the limits are `94rem` and `74rem`.
- The long label stays the name of each action for a screen reader, and it is the tooltip.
- A value that a limit or a gap can make low has the tag "At least this many".
- The section marks the first-time and the returning contributors as an estimate.
  While the history does not cover the look-back time, the section says "History starts" and the date.
- A metric without a value says why, for example that the connection does not read support events.
- The section has no peak viewers. Only **Violations this stream** and the naughty list have names of people.

Below the report, the section has the [naughty list](chat-bot.md#naughty-list) of the page.

### Violations this stream

This part lists the records of the [AI check](chat-bot.md#ai-check) from the start of the report to its end, or to now for a live report. It lists at most 500 records, the oldest first (`REPORT_VIOLATIONS_MAX`).
Each row has the time in the stream, the display name and the platform of the viewer, the category, and the action:

- **Hidden from the overlay**: the check kept the message off the overlay.
- **Timed out for** a length: the chatbot also deleted the message and timed out the viewer.
- **Not a problem**: the owner released the message.

The part has no message text. The records come from `chat_violations`, which the hourly cleanup deletes after 90 days. Thus an older report shows no violations.

`app/lib/stream-report-view.ts` makes the tiles, the support, and the timeline from a report. It is pure.

## PDF

**Download PDF** opens the print page of the report in a new tab: `/tools/reports/<id>/print` (issue #1158).
The page opens the print window of the browser. In it, the owner chooses **Save as PDF**.
The browser writes the PDF. Thus each script and right-to-left text shows as on the page, with no font in the file of the app.

- The page has the title of the stream, its start and end, its length, and its platforms.
  Then it has the same parts as the section: Audience, Direct tips, Support, Polls and Topics, and Timeline.
- The page uses the language of the owner. Times show in the time zone of the computer, with the name of the zone.
- The page reads the report with `GET /api/stream-reports/:id`, the API of the section. Thus the access rule of the CSV applies.
  Only the owner of the page reads it, and a deleted report gives no page.
- The PDF has the same counts as the section and the CSV. The anonymous support is a count only. The PDF has no user IDs. Only **Violations this stream** has names of people.
- A live report has no PDF: its counts can still change. **Download PDF** is unavailable, and the page says that the PDF comes after the stream.
- On paper, the page has dark text on white. The buttons do not print. A panel, a tile, or a row of the timeline stays on one page.
- A title, a poll, or a topic in a right-to-left script shows from right to left (`dir="auto"`).

## Privacy

A report has counts only. It has no platform user IDs and no person keys. Only **Violations this stream** has names: the display names of the violation records, for 90 days.

Anonymous support is one count for each platform. No row names a supporter.
The input types of the CSV have no names and no IDs of people. Thus the CSV cannot have them.

The direct tips are totals of each currency. No row has the name or the message of a supporter.

The time of a vote stays for 7 days only. The privacy policy tells this.
The privacy policy also tells the person keys, their look-back time, the topic features, and the retention of the reports.
