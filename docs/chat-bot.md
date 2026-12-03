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

The timeout lengths are 1 minute, 10 minutes, 1 hour, and 24 hours (`TIMEOUT_CHOICES`). Kick takes minutes, so each length is a whole number of minutes.
No call sends a reason. The platforms keep their own moderation log.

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
The owner is the actor, and the page is the target. The metadata has the platform, the source (`tools` or `dock`), and the length of a timeout.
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

An action takes the path of a moderation from Live chat, with all of its [checks](#checks-of-a-moderation). The object reads the settings from D1 again just before the action. Thus a filter that the owner just set to off does not act.

Each platform takes at most 20 automatic actions each minute (`AUTO_ACTIONS_MAX`, `AUTO_ACTION_WINDOW_MS`). Messages past this limit stay, and the log gets `filter_cap` one time each minute.
With this limit, a raid of spam cannot use all of the YouTube budget, and it cannot cause many 429 answers.
An action that the platform took writes an audit row, as a moderation does. The source is `filter`, and the metadata also has the name of the filter.

The repeat filter keeps the recent messages of each viewer in memory only. It keeps at most 5 messages of each viewer, for at most 60 seconds, and at most 5,000 viewers. A timer forgets a viewer 60 seconds after the last message, also when the chat is quiet. When the platform evicts the object, the memory starts again.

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

One post each second gives a maximum of 30 posts in 30 seconds on one platform.
The sender is the broadcaster, and Twitch allows 100 posts in 30 seconds for the broadcaster.

A long title gets shorter, so that the link stays whole. An answer is one line.

The waits of the commands are in the memory of the object. When the platform evicts the object, the waits start again.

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
The longest settings take about 15,600 characters:

| Part | Characters |
| --- | ---: |
| 20 custom commands: 16 for the id, 32 for the name, 400 for a reply of 200 escaped characters, and 60 for the keys | 10,160 |
| 5 timers: 16 for the id, 400 for the message, 52 for the keys, and 29 for `startedAt` | 2,485 |
| Platforms, moderation, built-in commands, and the YouTube switch | 360 |
| 4 filters, each with a timeout of 86,400 seconds | 268 |
| 50 blocked words of 40 characters, with their keys | 2,416 |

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
| Settings storage and API | `db/channel-schema.ts`, `app/server/chat-bot.server.ts`, `app/server/api/chat-bot.ts` |
| The chatbot in the ingest object | `app/server/chat-bot-host.ts` |
| Answers | `app/server/chat-bot-answers.server.ts` |
| Posts and moderation calls to the platforms | `app/server/chat-bot-send.server.ts` |
| Moderation body, API, and audit | `app/lib/chat-moderation.ts`, `app/server/chat-moderation.server.ts`, `app/server/api/chat-bot.ts`, `app/server/api/dock.ts` |
| Panel | `app/components/channels/chat-bot-panel.tsx`, `app/components/channels/chat-bot-lists.tsx` |
| Moderation in Live chat | `app/components/tools/live-chat.tsx`, `app/components/tools/live-moderation.tsx` |
