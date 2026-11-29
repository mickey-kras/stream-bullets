# Chatbot

The chatbot answers three commands in the chat of a connected channel: `!topic`, `!poll`, and `!schedule`.
It posts as the streamer's own account on Twitch, YouTube, and Kick. StreamBullets has no bot account.
The owner decided this in issue #1044. The issue also lists the later parts: custom commands, timers, and moderation.

The chatbot is off on each platform. The owner turns it on for each platform in the **Channels** section of **Streamer tools**.
The platform then needs one reconnect, because the reconnect asks for the permission to post.
Each command has its own switch and its own wait.

## Behavior

1. A verified delivery or a YouTube poll gives the `ChannelIngest` object of the page a chat message.
2. The object sends each live event to its consumers. It also gives each live event to the chatbot (`ChatBotHost`).
3. The chatbot reads the first word of a chat message. It acts only on `!topic`, `!poll`, and `!schedule`, in any case.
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

## Limits

| Limit | Value | Constant |
| --- | --- | --- |
| Wait of a command on one platform | 30 seconds by default, 5 to 600 seconds | `COMMAND_COOLDOWN_DEFAULT_SEC`, `COMMAND_COOLDOWN_MIN_SEC`, `COMMAND_COOLDOWN_MAX_SEC` |
| Answers to one viewer for one command | One each minute | `VIEWER_COOLDOWN_MS` |
| Posts on one platform | One each second | `POST_GAP_MS` |
| Wait after the platform answers 429 | 30 seconds | `RATE_LIMIT_WAIT_MS` |
| Length of an answer | 200 graphemes | `REPLY_MAX` |
| Settings refresh in the object | 60 seconds, or at once after a save | `CONFIG_TTL_MS` |

With three commands and the shortest wait, one platform gets a maximum of 18 posts in 30 seconds.
Twitch allows 20 posts in 30 seconds for a sender who is not a moderator. The broadcaster gets 100.

A long title gets shorter, so that the link stays whole. An answer is one line.

The waits are in the memory of the object. When the platform evicts the object, the waits start again.

## Permissions

| Platform | Scope for posting | Call to the platform |
| --- | --- | --- |
| Twitch | `user:write:chat` | `POST https://api.twitch.tv/helix/chat/messages` with the user token, `broadcaster_id` and `sender_id` set to the channel |
| YouTube | `https://www.googleapis.com/auth/youtube.force-ssl` | `POST https://www.googleapis.com/youtube/v3/liveChat/messages?part=snippet` on the live chat of the broadcast |
| Kick | `chat:write` | `POST https://api.kick.com/public/v1/chat` with `type: "user"` and the channel |

Connect and reconnect ask for the scope only when posting is on for the platform.
The callback gives `chat_denied` when posting is on and the provider did not give the scope. The channel then connects for chat.
YouTube has no scope only for posts. `youtube.force-ssl` also allows changes to the channel. The chatbot uses it only to post.

`GET /api/channels` gives a posting state for each platform. It never names a scope.

| State | Meaning |
| --- | --- |
| `off` | Posting is off. |
| `ready` | Posting is on, and the authorization has the scope. |
| `reconnect` | Posting is on, but the authorization does not have the scope. The panel shows a **Reconnect** button. |
| `paused` | YouTube posting stopped for the quota day. |

When Twitch or Kick refuses a post with 403, the chatbot removes the posting scope from the stored scopes of the connection.
The state is then `reconnect`. A 401 marks the connection `needs_reauth`, as for chat.

To stop the chatbot, the owner turns the platform off. To remove the permission, the owner also removes StreamBullets in the settings of the platform.

## YouTube quota

A post costs 20 units of the quota of the YouTube Data API (`YOUTUBE_POST_UNITS`).
It counts against the budget of the page and the shared budget, with chat reading.
A post that takes a budget past 80% (`YOUTUBE_LOW_BUDGET_SHARE`) does not go out. Thus chat reading keeps the last 20% of each budget.
The state is then `paused` until the quota day ends at midnight Pacific Time.

The YouTube posts at the shortest wait cost a maximum of 3 posts each 5 seconds: 43,200 units each hour.
The budget of a page is 9,000 units, so posting stops when that budget gets to 7,200 units.
The [load model](live-room-capacity.md#load-model) has the effect on the targets of issue #1028.

## Security and privacy

- A message from a reconnect snapshot is not live. A message that came more than 30 seconds after the viewer sent it is not live. Neither runs a command.
- An answer never starts with `!`, `！`, or `/`. A title that starts with one gets `» ` before it. Thus the chatbot cannot run its own commands or a command of the platform.
- The logs have the platform, a fixed code, and an HTTP status. They never have a message, a user ID, a title, or a token.
- The viewer waits hold the platform user ID of a viewer who used a command, for one minute, in memory only. They hold no message text.
- The chatbot posts nothing in the test deployment (`APP_ENV=test`) and nothing while `CHANNELS_OFF` turns the feed off.

## Facts not checked

The official documentation does not give these facts. Check them before a change that depends on them.

- The longest message that YouTube takes in a live chat.
- The send rate that YouTube allows. The API gives `rateLimitExceeded` only.
- The rate limits of Kick for chat and moderation. The API gives 429 only.
- Whether a Kick post with `type: "user"` from the broadcaster needs more than `chat:write`.

## Code

| Part | File |
| --- | --- |
| Settings, scopes, and safe answers | `app/lib/chat-bot.ts` |
| Settings storage and API | `db/chat-bot-schema.ts`, `app/server/chat-bot.server.ts`, `app/server/api/chat-bot.ts` |
| The chatbot in the ingest object | `app/server/chat-bot-host.ts` |
| Answers | `app/server/chat-bot-answers.server.ts` |
| Posts to the platforms | `app/server/chat-bot-send.server.ts` |
| Panel | `app/components/channels/chat-bot-panel.tsx` |
