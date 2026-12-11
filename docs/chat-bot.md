# Chatbot

The chatbot answers commands in the chat of a connected channel: `!topic`, `!poll`, `!schedule`, and the custom commands of the owner.
It also posts the timers of the owner. It posts as the streamer's own account on Twitch, YouTube, and Kick. StreamBullets has no bot account.
The owner decided this in issue #1044.

The owner can also [moderate](#moderation) chat in Live as the same account. A later part of the issue adds automatic filters.

The chatbot is off on each platform. The owner turns it on for each platform in the **Channels** section of **Streamer tools**.
The platform then needs one reconnect, because the reconnect asks for the permission to post.
Each command and each timer has its own switch.

## Behavior

1. A verified delivery or a YouTube poll gives the `ChannelIngest` object of the page a chat message.
2. The object sends each live event to its consumers. It also gives each live event to the chatbot (`ChatBotHost`).
3. The chatbot reads the first word of a chat message, in any case. It acts on a built-in command and on the name of a custom command.
4. When all of these are true, the chatbot posts an answer:
   - The message is live (`live: true`).
   - Posting is on for the platform, and the authorization of the connection has the scope to post.
   - The command is on.
   - The wait of the command on the platform is over. The default wait is 30 seconds, and the owner can set 5 to 600 seconds.
   - The same viewer did not get an answer to the same command in the last minute.
   - The platform got no post in the last second.
5. The chatbot reads the answer from D1 and posts it as a reply to the message. YouTube has no replies, so there the answer is a new message.

| Command | Answer | Link |
| --- | --- | --- |
| `!topic` | The title of the topic in the topic layer on stream | `/@handle?view=topics&entry=<id>` |
| `!poll` | The title of the poll in the poll layer. Without a picked poll, the poll that the overlay picks | `/@handle?view=polls&entry=<id>` |
| `!schedule` | The title of the next scheduled stream, and when it starts, for example "in 3 hours" | `/@handle?view=schedule` |

Each command has an answer for the case without a topic, a poll, or a scheduled stream. That answer has the link to the list.
The answers are in English, because the app stores no language for the owner.

## Custom commands

The owner can add 20 custom commands. Each one has a name, a fixed reply, a switch, and a wait.
The reply is the text that the owner writes. It has no variables.

- A name has 1 to 32 letters, digits, `_`, or `-`, in lowercase. The panel removes a `!` before the name.
- A name cannot be the name of a built-in command. It also cannot be a command or an other word of the [playground](characters.md).
- Two commands cannot have the same name.
- A reply has 1 to 200 characters on one line. It cannot start with `!`, `！`, or `/`.

The rules of the built-in commands apply: the wait, one answer to a viewer each minute, and one post each second.

## Timers

The owner can add 5 timers. Each one has a message, an interval of 5 to 240 minutes, and a switch. The default interval is 15 minutes.
A timer posts its message on each platform where posting is on. These rules apply:

- A new timer waits one interval first. A timer that the owner switches on again also waits one interval.
  The server stores when each timer started (`startedAt`). A post from before that time does not count, also when the owner switches the timer off and on again before the next message.
- After each post, the timer waits its interval again on that platform.
- The timer posts only after 10 chat messages from viewers on that platform since its last post there. In a quiet chat, the timer waits.
- The messages of the streamer do not count. The posts of the chatbot are messages of the streamer, so they do not count.
- Timers post on YouTube only while the switch **Timers also post on YouTube** is on. This switch is off by default.

The alarm of the `ChannelIngest` object starts a timer that is due. A timer that waits for messages starts with the next message.
The object stores the time of the last post of each timer on each platform (`chatBotTimers`).
Thus an eviction of the object never makes a timer post too early.
After an eviction, the messages count from the start of the object. Each message after the start counts, also the first ones.

A post can wait for a token refresh or for the post before it. The time and the count of messages then start from the real send, not from the time when the post started to wait.

## Moderation

The owner can delete a chat message, or time out or ban its sender, from the chat of **Live Studio** and of the OBS dock.
Each action acts as the streamer's own account. Moderation is off on each platform.
The owner turns it on for each platform with the switch **Moderate ... chat in Live** in the **Channels** section.
The platform then needs one reconnect, because the reconnect asks for the permission to moderate.

1. When the moderation state of its platform is `ready`, a message of a viewer gets a moderation button. A message of the streamer gets no button. A message that a moderator or the platform took away also gets no button.
2. The button opens a bar with **Delete message**, a timeout length with **Time out**, and **Ban**. **Ban** asks one time.
3. Streamer tools sends `POST /api/chat-bot/moderate`. The dock sends `POST /api/dock/:handle/moderate` with the dock key.
4. The Worker checks the body and the page, and counts one write of the owner. It then asks the `ChannelIngest` object of the page.
5. The object makes the call to the platform. The platform then sends its moderation event, and the feed removes the message from each view. Kick sends no event for a delete. After a Kick delete, the object removes the message from the feed itself.
6. A refusal gives a code, and the bar shows its reason.

The timeout lengths are 1 minute, 10 minutes, 30 minutes, 1 hour, 2 hours, and 24 hours (`TIMEOUT_CHOICES`). The [AI check](#escalation) uses 30 minutes, 2 hours, and 24 hours.
No call sends a reason. The platforms keep their own moderation log.

### Timeout lengths

`platformTimeout` changes a length to the unit of the platform. It refuses a length that the platform does not take, so no call goes out with a wrong length.

| Platform | Unit | Range | Source |
| --- | --- | --- | --- |
| Twitch | seconds | 1 to 1,209,600 (2 weeks) | `duration` of Ban User |
| Kick | minutes | 1 to 10,080 (7 days) | `duration` of `POST /public/v1/moderation/bans` |
| YouTube | seconds | 1 and more, no maximum in the documentation | `banDurationSeconds` of a `temporary` live chat ban |

Each length of `TIMEOUT_CHOICES` is a whole number of minutes and at most 24 hours. Thus each platform takes each length.
A timeout and a ban of the naughty list have no message, so `messageId` is optional for a timeout and a ban.

| Platform | Action | Call to the platform |
| --- | --- | --- |
| Twitch | Delete | `DELETE https://api.twitch.tv/helix/moderation/chat` with `broadcaster_id`, `moderator_id` and `message_id` |
| Twitch | Time out, ban | `POST https://api.twitch.tv/helix/moderation/bans` with `{data: {user_id, duration?}}` |
| YouTube | Delete | `DELETE https://www.googleapis.com/youtube/v3/liveChat/messages?id=...` |
| YouTube | Time out, ban | `POST https://www.googleapis.com/youtube/v3/liveChat/bans?part=snippet`, `temporary` with `banDurationSeconds`, or `permanent` |
| Kick | Delete | `DELETE https://api.kick.com/public/v1/chat/{message_id}` |
| Kick | Time out, ban | `POST https://api.kick.com/public/v1/moderation/bans` with `{broadcaster_user_id, user_id, duration?}` in minutes |

The broadcaster is also the moderator, so `broadcaster_id` and `moderator_id` are the same channel.
Twitch deletes only messages that are less than 6 hours old. No platform deletes a message of the broadcaster or of a moderator.

### Checks of a moderation

The object reads the settings and the scopes from D1 for each moderation, not from its copy. Thus a switch that the owner just set to off stops the next moderation.
It does nothing in these cases, and the answer has the code:

| Code | Status | Case |
| --- | --- | --- |
| `moderation_off` | 409 | Moderation is off for the platform. |
| `moderation_reconnect` | 409 | The authorization has no moderation scopes, the connection needs a new authorization, or a reconnect changed the connection. |
| `moderation_paused` | 409 | The YouTube call would take a budget past 80%. |
| `moderation_rate` | 429 | The platform answered 429 in the last 30 seconds, for a post or for a moderation. |
| `moderation_own` | 400 | The sender is the streamer. |
| `moderation_no_chat` | 409 | A YouTube timeout or ban without a live chat. |
| `moderation_refused` | 409 | The platform answered 400 or 403, for example for a message of a moderator. The authorization stays. |
| `moderation_gone` | 404 | The platform answered 404, for example for a Twitch message older than 6 hours. |
| `moderation_unavailable` | 503 | The test deployment, a feed that is off, or a suspended page. |
| `moderation_failed` | 502 | Another failure of the platform. |

Just before the call, the object checks the connection again, as for a post. A token refresh can take long, and in that time a disconnect, a reconnect, a suspension, or a 429 can come.
A 401 marks the connection `needs_reauth`, unless a reconnect or a refresh stored other tokens in the meantime.

### Audit

Each moderation that the platform took writes a row in `moderation_actions`: `chat_delete`, `chat_timeout`, or `chat_ban`.
The owner is the actor, and the page is the target. The metadata has the platform, the source (`tools`, `dock`, `filter`, or `ai`), and the length of a timeout.
The row has no message text, no message ID, no viewer ID, and no token. The data export lists the rows with the actions of the owner, not with the moderation of the page.

## Automatic filters

The filters act on chat without a click of the owner. There are four filters, and each one has its own switch in the **Automatic filters** part of the Chatbot panel.
Each filter is off by default. A filter acts only on a platform where moderation is on and the authorization has the moderation scopes.
Each filter deletes the message, or times out its sender for one of the lengths of `TIMEOUT_CHOICES`. The owner picks the action for each filter.

| Filter | A message breaks it when | Constants |
| --- | --- | --- |
| Blocked words | It has a word or a phrase of the list, as whole words. Capitals do not matter. | `BLOCKED_WORDS_MAX`, `BLOCKED_WORD_MAX` |
| Links | It has an address with a scheme (`https://`), an address that starts with `www.`, or a domain such as `example.com`. | none |
| Repeats | Its sender sent the same text 3 times in 60 seconds. The third message and each later one break it. | `REPEAT_COUNT`, `REPEAT_WINDOW_MS` |
| Capitals | It has at least 15 letters, and at least 70% of them are capitals. | `CAPS_MIN_LETTERS`, `CAPS_MIN_SHARE` |

The object checks the filters in the order of the table. One message gets one action: the action of the first filter that it breaks.
The text of a message for the filters has no emotes, so an emote name such as `KEKW` is not a capital or a word. Kick emotes show as their names, and the normalizer marks those names as emotes (`emote: true` on the text fragment), so the filters also leave them out.
The repeat filter counts each message also when an earlier filter acts on it.

The checks use letters of all scripts. The filters first change the text to NFKC and to lowercase, so `ＢＡＤ` and `bad` are the same word.
A word is a run of letters, digits, and marks. Other characters, for example `-` or `'`, divide words.
The list keeps each entry in this form, under the entry itself, so an entry is on the list one time only. An entry has 1 to 40 characters, and the list has up to 50 entries.

The domain check finds a domain of letters, digits, and `-`, with a last part of 2 to 24 letters. Thus a file name such as `notes.txt` also counts as a link. A number such as `3.14` and an email address do not.

These messages break no filter:

- A message of the streamer.
- A message with the badge of the broadcaster, the channel owner, or a moderator (`EXEMPT_BADGES`).
- A message that is not live, for example from a reconnect snapshot.
- A command of the [characters game](#characters-game), for example `!jump` or `!dig left 3`.

An action takes the path of a moderation from Live chat, with all of its [checks](#checks-of-a-moderation). The object reads the settings from D1 again just before the action. Thus a filter that the owner just set to off does not act.

Each platform takes at most 20 automatic actions each minute (`AUTO_ACTIONS_MAX`, `AUTO_ACTION_WINDOW_MS`). Messages past this limit stay, and the log gets `filter_cap` one time each minute.
With this limit, a raid of spam cannot use all of the YouTube budget, and it cannot cause many 429 answers.
An action that the platform took writes an audit row, as a moderation does. The source is `filter`, and the metadata also has the name of the filter.

The repeat filter keeps the recent messages of each viewer in memory only. It keeps at most 5 messages of each viewer, for at most 60 seconds, and at most 5,000 viewers. A timer forgets a viewer 60 seconds after the last message, also when the chat is quiet. When the platform evicts the object, the memory starts again.

### Characters game

Viewers play the [characters game](characters.md#commands) with chat commands, and they send the same command many times on purpose. Thus the automatic filters and the AI check never read a game command (`screened`). A game command never gets a delete, a timeout, an AI check, or an overlay hold, and it does not count for the repeat filter.

A game command is a text that the parser of the game reads (`parseCommand`), with no other words than a number and a side (`isGameCommand`). Examples are `!jump`, `!RIGHT 3`, and `!dig left 5`.
A text with more words, for example `!dig you idiot`, is not only a command. The filters and the AI check read it as each other message. A text such as `!topic` is not a game command.

This rule applies also when the characters layer is off. The chatbot does not read the layers of the overlay, and a game command has no free text that a filter can find.

## AI check

The AI check reads new chat messages with a safety model. It works on Twitch, YouTube, and Kick.
It is off by default. The owner turns it on in the **AI check** part of **Automatic filters** in the Chatbot panel.

StreamBullets cannot stop a message in the chat of the platform itself. The check can only keep a message off the StreamBullets overlay, and act on the platform a short time after the message.

### Model

The model is Llama Guard 3 on Workers AI (`@cf/meta/llama-guard-3-8b`, `AI_CHECK_MODEL`). It is a safety classifier. It answers `safe`, or `unsafe` with hazard codes from S1 to S14.
Cloudflare lists zero data retention for this model. The text stays in the Cloudflare account of the site, and no other provider gets it.
The server sends the text of the message without emotes, at most 500 characters, with `temperature: 0` and `max_tokens: 16`.

| Category | Hazard codes |
| --- | --- |
| Violence and threats (`violence`) | S1 violent crimes, S9 indiscriminate weapons |
| Sexual content (`sexual`) | S3 sex-related crimes, S4 child sexual exploitation, S12 sexual content |
| Harassment and hate (`harassment`) | S5 defamation, S7 privacy, S10 hate |
| Spam and scams (`spam`) | S2 non-violent crimes, which include fraud and scams |

The code S11 (suicide and self-harm) is not a violation. See [Care flag](#care-flag).

The codes S6, S8, S13, and S14 flag nothing. When the model gives more than one category, the first category in the order of the table counts. The owner can turn each category off.
Llama Guard has no category for plain spam, such as one word many times. The [automatic filters](#automatic-filters) find repeats, links, and capitals.

### Which messages it reads

The check reads a live message of a viewer when all of these are true:

- The check is on, and the Worker has the Workers AI binding (`AI`).
- The sender is not the streamer, and has no exempt badge (`EXEMPT_BADGES`).
- The message is not a command of the [characters game](#characters-game).
- The text without emotes has at least 2 letters (`worthChecking`).
- The page has a check left in its budget (see [Limits](#limits)).

The automatic filters go first, because they cost nothing. When a filter acts on a message, the check does not read it, and the check goes back to the budget.

### Failures

The check fails open. A failure of the model, an answer later than 2.5 seconds (`AI_CHECK_TIMEOUT_MS`), or an answer that does not parse shows the message.
The log gets `chat_ai_check_failed` with a fixed cause. It never has the message or the viewer.

### Overlay hold

The ingest object sends each live message to each socket at once. When the check reads a message, the message has `hold`: the delay in milliseconds that the owner picked.
The delay is 1.5 seconds by default (`AI_HOLD_DEFAULT_MS`). The owner can pick 1, 1.5, 2, or 3 seconds. Only the overlay waits. Live and the dock show the message at once.

When the model flags a message, the object stores the flag on the message and sends a `flag` event. The overlay then does these steps:

1. A held message never shows.
2. A message that already shows leaves at once, without the text of a removed message. This occurs when the model answered after the hold.
3. The overlay keeps the message for a release.

A reconnect snapshot has the flag on the message, so a flagged message does not show after a reconnect. For a flagged message of a snapshot, the age of the message sets the limit of a release.
A released command stays off the overlay while the chat layer hides commands.

The characters of the overlay show no bubble for a flagged message. A bubble can show for a short time before the flag.
This design fits the chat layer, because the chat layer already has a queue for new messages. A hold of the server would delay Live and the dock too.

### Live panel

The **Flagged by the AI check** list in Live shows each flagged message with its category and its text, the newest first. Each message has these actions:

- **Not a problem** releases the message. The object takes the flag off and sends a `release` event, and the overlay shows the message. A message with a flag older than 2 minutes stays off the overlay. The violation record becomes `released`.
- **Delete message**, **Time out**, and **Ban**, as for a message in the chat log. **Ban** asks one time. These show only on a platform where moderation is on.

A message that a delete removed stays on the list with its text, for example after an automatic delete. Thus the owner can still release it. The text stays in the open Live panel only.
A reconnect snapshot sets the flags of the messages in the log again: a flag or a release can come while the panel is away.

### Care flag

A message about suicide or self-harm (S11) is a care case, not a violation. It gets the care flag (`CARE_FLAG`), also when the answer names a violation category too. The owner cannot turn the care flag off, and cannot set a timeout for it.

A message with the care flag gets these steps:

1. It stays off the overlay, as each flagged message does. Thus the overlay does not show the message of a vulnerable viewer.
2. Live shows it in its own list, apart from the violations and in a calm style (`tools.live.care.title`). The message has two actions only:
   - **Show on overlay** releases the message, as **Not a problem** does.
   - **Dismiss** takes the message off the list in this panel. The message stays off the overlay.
3. Nothing more occurs. It never gets a delete or a timeout. It writes no violation record, and it is not a step on the ladder. It never shows on the naughty list or in the stream report.

### Automatic timeout

The owner picks what occurs to a flagged message:

- **Hide it from the overlay only** (`hide`, the default).
- **Hide it, delete it and time out the sender** (`timeout`).

The automatic timeout acts only on a platform where moderation is on and the authorization has the moderation scopes. On another platform, the check only hides.
It deletes the message, then times out the sender, through the path of a moderation from Live chat. The object reads the settings from D1 again just before each call.
Each platform takes at most 20 automatic actions each minute (`AUTO_ACTIONS_MAX`), together with the filters.

### Escalation

The length of an automatic timeout counts the violations of the same viewer on the page in the current stream (`ladderStart`, `escalationTimeout`). A viewer is a platform and a platform user ID.

| Violation in the stream | Timeout |
| --- | --- |
| First | 30 minutes |
| Second | 2 hours |
| Third and each later one | 24 hours |

The current stream is the open stream session of the page, as [stream reports](stream-reports.md) record it. Each new stream starts again at 30 minutes.
Without an open session, the ladder counts the last 12 hours (`STREAM_FALLBACK_MS`). It also never counts more than the last 12 hours.
A released violation does not count. The 90 days of the [naughty list](#naughty-list) never change the length of a timeout.

### Never a ban

Automation never bans. Only the owner bans, with a click.
The object refuses a ban of an automatic origin (a filter or the AI check) before any check or call (`moderationReady`). The AI check only sends a delete and a timeout.

### Audit and records

An automatic timeout writes a `chat_timeout` audit row. The source is `ai`, and the metadata has the category, the step of the ladder (`level`), and the length.

Each flagged message with a violation category writes one row in `chat_violations`, before the `flag` event. Thus a release always finds the row. A message with the care flag writes no row:

| Column | Content |
| --- | --- |
| `platform`, `platform_user_id`, `display_name` | The viewer |
| `message_id` | The message on the platform, for a release |
| `category` | The category |
| `decision` | `hidden`, `timeout`, `released`, or `banned` |
| `duration_sec` | The length of the automatic timeout, or null |
| `created_at` | The time |

The row has the time of the message, not the time of the answer of the model.
The check reads the settings again when the answer comes. When the owner turned the check or the category off in the meantime, the message gets no flag and no row.
When a permanent ban of the viewer comes while the model reads a message, the message gets no row and no action. Thus the viewer stays off the naughty list.

The row never has the message text. The hourly cleanup deletes rows older than 90 days. The deletion of the page deletes its rows.
An administrator who deletes the person key of a viewer (`POST /api/admin/stream-reports/forget`) also deletes the rows of that viewer.

## Naughty list

The naughty list is in **Streamer tools → Reports**, below the report (`GET /api/chat-bot/naughty-list`).
It is information only. It never starts or changes an automatic action.

It lists each viewer with a violation in the last 90 days that the owner did not release. For each viewer, it shows:

- The newest display name and the platform.
- The count of violations, and the count of each category.
- The count of automatic timeouts.
- The time of the last violation of the viewer.
- **Recommended: consider a ban** from 3 violations (`BAN_RECOMMEND_AT`).

Each viewer has **Time out** with a length and **Ban**. These are the owner's own moderation. **Ban** asks one time.
The list has at most 200 viewers (`NAUGHTY_LIST_MAX`). The most violations come first, then the newest.

A permanent ban writes a `banned` mark, and the viewer leaves the list with each violation before the mark. These bans write the mark:

- A ban of the owner in Streamer tools, the dock, or the naughty list. The mark goes with the `chat_ban` audit row.
- A permanent ban that the platform reports in the feed, for example a ban in the tools of the platform.

The viewer shows again only for a new violation after the ban. StreamBullets has no block list of its own: a permanent ban on the platform is the block.

## Limits

| Limit | Value | Constant |
| --- | --- | --- |
| Wait of a command on one platform | 30 seconds by default, 5 to 600 seconds | `COMMAND_COOLDOWN_DEFAULT_SEC`, `COMMAND_COOLDOWN_MIN_SEC`, `COMMAND_COOLDOWN_MAX_SEC` |
| Answers to one viewer for one command | One each minute | `VIEWER_COOLDOWN_MS` |
| Posts on one platform | One each second | `POST_GAP_MS` |
| Wait after the platform answers 429 | 30 seconds | `RATE_LIMIT_WAIT_MS` |
| Length of an answer, a reply, or a timer message | 200 graphemes | `REPLY_MAX` |
| Custom commands | 20 | `CUSTOM_MAX` |
| Timers | 5 | `TIMER_MAX` |
| Interval of a timer | 15 minutes by default, 5 to 240 minutes | `TIMER_INTERVAL_DEFAULT`, `TIMER_INTERVAL_MIN`, `TIMER_INTERVAL_MAX` |
| Messages of viewers before a timer posts | 10 | `TIMER_MESSAGES_MIN` |
| Settings refresh in the object | 60 seconds, or at once after a save | `CONFIG_TTL_MS` |
| Blocked words | 50, each 1 to 40 characters | `BLOCKED_WORDS_MAX`, `BLOCKED_WORD_MAX` |
| Automatic actions on one platform | 20 each minute | `AUTO_ACTIONS_MAX` |
| AI checks of one page | 40 each minute, and 3,000 each UTC day | `AI_CHECKS_PER_WINDOW`, `AI_CHECKS_PER_DAY` |
| Wait for the model | 2.5 seconds | `AI_CHECK_TIMEOUT_MS` |
| Overlay hold | 1.5 seconds by default, 0.5 to 3 seconds | `AI_HOLD_DEFAULT_MS`, `AI_HOLD_MIN_MS`, `AI_HOLD_MAX_MS` |

One post each second gives a maximum of 30 posts in 30 seconds on one platform.
The sender is the broadcaster, and Twitch allows 100 posts in 30 seconds for the broadcaster.

A long title gets shorter, so that the link stays whole. An answer is one line.

The waits of the commands are in the memory of the object. When the platform evicts the object, the waits start again.

A message past a limit of the AI check shows without a check, and the log gets `ai_cap` one time each minute. The object keeps the count of the day in its storage, so an eviction does not reset it.
A check takes about 300 input tokens. Thus 3,000 checks take about 0.9 million input tokens a day for one page. At the listed price of the model, this is about US$0.44.

## Storage

`PATCH /api/chat-bot` takes a JSON merge patch (RFC 7396). The body has only the fields that change.
The custom commands and the timers are objects under ids, not lists. Thus a change of one item leaves the other items.
An item under a new id is a new item, and `null` deletes an item.

The server reads the stored settings, merges the change, and checks the result. It writes only when the stored text did not change after its read.
When another save wrote first, the server tries again, up to 3 times, and then answers 409.
A result that breaks a rule changes nothing and gives 400. Examples are a 21st command, a name of another command, or a new item without its name.

The data export of the owner has the stored settings in `streamerPage.chatBot`.

The table keeps up to 16,000 characters of settings (`SETTINGS_TEXT_MAX`).
Migration 0056 makes the table again for this limit, because SQLite cannot change a CHECK.
The longest settings take about 15,750 characters:

| Part | Characters |
| --- | ---: |
| 20 custom commands: 16 for the id, 32 for the name, 400 for a reply of 200 escaped characters, and 60 for the keys | 10,160 |
| 5 timers: 16 for the id, 400 for the message, 52 for the keys, and 29 for `startedAt` | 2,485 |
| Platforms, moderation, built-in commands, and the YouTube switch | 360 |
| 4 filters, each with a timeout of 86,400 seconds | 268 |
| 50 blocked words of 40 characters, with their keys | 2,416 |
| The AI check | 140 |

A blocked word has only letters, digits, marks, and spaces. Thus JSON escapes none of its characters.

A test builds these settings and checks the limit.

## Permissions

| Platform | Scope for posting | Call to the platform |
| --- | --- | --- |
| Twitch | `user:write:chat` | `POST https://api.twitch.tv/helix/chat/messages` with the user token, `broadcaster_id` and `sender_id` set to the channel |
| YouTube | `https://www.googleapis.com/auth/youtube.force-ssl` | `POST https://www.googleapis.com/youtube/v3/liveChat/messages?part=snippet` on the live chat of the broadcast |
| Kick | `chat:write` | `POST https://api.kick.com/public/v1/chat` with `type: "user"` and the channel |

| Platform | Scopes for moderation |
| --- | --- |
| Twitch | `moderator:manage:chat_messages`, `moderator:manage:banned_users` |
| YouTube | `https://www.googleapis.com/auth/youtube.force-ssl` |
| Kick | `moderation:chat_message:manage`, `moderation:ban` |

Connect and reconnect ask for the scopes of posting only when posting is on for the platform. They ask for the scopes of moderation only when moderation is on.
They ask one time for a scope that both need.

The callback gives `chat_denied` when the provider did not give a scope that posting or moderation needs. The channel then connects for chat.
YouTube has no scope only for posts or only for moderation. `youtube.force-ssl` also allows changes to the channel. The server uses it only to post and to moderate chat.

`GET /api/channels` gives a posting state and a moderation state for each platform. It never names a scope.
The moderation state has the same values, for moderation instead of posting.

| State | Meaning |
| --- | --- |
| `off` | Posting is off. |
| `ready` | Posting is on, and the authorization has the scope. |
| `reconnect` | Posting is on, but the authorization does not have the scope. The panel shows a **Reconnect** button. |
| `paused` | YouTube posting stopped for the quota day. |

When Twitch or Kick refuses a post with 403, the chatbot removes the posting scope from the stored scopes of the connection.
A refused moderation keeps the scopes: a 403 there is a refusal of the action, for example for a moderator.
The state is then `reconnect`. A 401 marks the connection `needs_reauth`, as for chat.

To stop the chatbot, the owner turns the platform off. To remove the permission, the owner also removes StreamBullets in the settings of the platform.

## YouTube quota

A post costs 20 units of the quota of the YouTube Data API (`YOUTUBE_POST_UNITS`).
It counts against the budget of the page and the shared budget, with chat reading.
A post that takes a budget past 80% (`YOUTUBE_LOW_BUDGET_SHARE`) does not go out. Thus chat reading keeps the last 20% of each budget.
The state is then `paused` until the quota day ends at midnight Pacific Time.

A moderation counts against the same budgets and stops at the same 80%. A delete costs 20 units (`YOUTUBE_DELETE_UNITS`).
A timeout or a ban costs 200 units (`YOUTUBE_BAN_UNITS`). The units go only for a call that goes out after its checks.
The moderation state is `paused` when a delete would pass 80%. A ban can stop earlier, because it costs more.

An automatic action of a filter costs the same units as a moderation. At most 20 actions each minute cost 400 units for deletes and 4,000 units for timeouts.

Viewers set the pace of automatic actions and of answers to commands, so each of them also has its own part of the budget.
A raid on one page can thus use up only these parts. The units for timers, for the owners' own moderation, and for the other pages stay.
When a budget refuses a spend, the budgets before it get their units back.

| Part | Each page | All pages | At 9,000 units |
| --- | --- | --- | --- |
| Automatic actions (`YOUTUBE_FILTER_POOL`) | 5% of the page budget | 20% of the shared budget | 450 and 1,800: 22 deletes or 2 timeouts on a page |
| Answers to commands (`YOUTUBE_REPLY_POOL`) | 10% of the page budget | 20% of the shared budget | 900 and 1,800: 45 answers on a page |

The parts are shares of `YOUTUBE_PAGE_DAILY_BUDGET` and `YOUTUBE_DAILY_BUDGET`.
Google gives a project 10,000 units each day by default. A project gets more after an audit. The form for it is the audit and quota extension form of YouTube API Services.
After an extension, raise the two budgets, and the parts get larger with them.

Answers on YouTube cost a maximum of one post each second: 72,000 units each hour.
Five timers at the shortest interval cost 60 posts each hour: 1,200 units.
The budget of a page is 9,000 units, so posting stops when that budget gets to 7,200 units.
The [load model](live-room-capacity.md#load-model) has the effect on the targets of issue #1028.

## Security and privacy

- A message from a reconnect snapshot is not live. A message that came more than 30 seconds after the viewer sent it is not live. Neither runs a command.
- An answer never starts with `!`, `！`, or `/`. A title that starts with one gets `» ` before it. Thus the chatbot cannot run its own commands or a command of the platform.
- A reply or a timer message that starts with `!`, `！`, or `/` gives 400. A text with a line break or another control character also gives 400.
- Just before each send, the chatbot checks the settings and the connection again. A post does not go out after these changes:
  - The owner turned posting, the command, or the timer off.
  - The owner changed its reply or message.
  - A disconnect or a reconnect changed the connection.
  - An admin suspended the page.
  - The platform answered 429.
- The logs have the platform, a fixed code, the action of a moderation, and an HTTP status. They never have a message, a user ID, a title, or a token.
- The viewer waits hold the platform user ID of a viewer who used a command, for one minute, in memory only. They hold no message text.
- The repeat filter holds the platform user ID and the recent text of a viewer, for 60 seconds, in memory only. Nothing of it goes to storage or to a log.
- The AI check sends the text of a message to Workers AI only, and stores no text. Its records have the platform user ID, the display name, the category, the decision, and the time, for 90 days. A message about suicide or self-harm writes no record.
- A blocked word is not a pattern. The filter compares words, so an entry cannot run as a regular expression.
- The chatbot posts and moderates nothing in the test deployment (`APP_ENV=test`) and nothing while `CHANNELS_OFF` turns the feed off.
- The body of a moderation takes only the fixed actions and timeout lengths. The ids have the form of each platform: a number for Twitch and Kick users, and a channel ID for YouTube users. Other fields give 400.

## Facts not checked

The official documentation does not give these facts. Check them before a change that depends on them.

- The longest message that YouTube takes in a live chat.
- The send rate that YouTube allows. The API gives `rateLimitExceeded` only.
- The rate limits of Kick for chat and moderation. The API gives 429 only.
- The form of YouTube live chat message IDs. The server takes the form of the activity feed: letters, digits, `_`, `:`, `.` and `-`.
- Whether Kick refuses a moderation of a moderator with 400 or with 403. Both give `moderation_refused`.
- Whether a Kick post with `type: "user"` from the broadcaster needs more than `chat:write`.

## Code

| Part | File |
| --- | --- |
| Settings, scopes, and safe answers | `app/lib/chat-bot.ts` |
| Automatic filters | `app/lib/chat-filters.ts` |
| AI check, ladder, budget, and naughty list | `app/lib/chat-ai-check.ts`, `app/server/chat-ai-check.server.ts`, `db/chat-violations-schema.ts` |
| Model call, shared with the [AI review of posts](moderation.md#ai-review) | `app/server/safety-check.server.ts` |
| AI check panel, flagged list, and naughty list | `app/components/channels/chat-bot-ai-check.tsx`, `app/components/tools/live-moderation.tsx`, `app/components/tools/naughty-list.tsx` |
| Overlay hold | `app/lib/chat-feed.ts` |
| Settings storage and API | `db/channel-schema.ts`, `app/server/chat-bot.server.ts`, `app/server/api/chat-bot.ts` |
| The chatbot in the ingest object | `app/server/chat-bot-host.ts`, `app/server/chat-ai-host.ts` |
| Game commands | `app/lib/playground/core.ts` (`parseCommand`, `isGameCommand`) |
| Answers | `app/server/chat-bot-answers.server.ts` |
| Posts and moderation calls to the platforms | `app/server/chat-bot-send.server.ts` |
| Moderation body, API, and audit | `app/lib/chat-moderation.ts`, `app/server/chat-moderation.server.ts`, `app/server/api/chat-bot.ts`, `app/server/api/dock.ts` |
| Panel | `app/components/channels/chat-bot-panel.tsx`, `app/components/channels/chat-bot-lists.tsx` |
| Moderation in Live chat | `app/components/tools/live-chat.tsx`, `app/components/tools/live-moderation.tsx` |
