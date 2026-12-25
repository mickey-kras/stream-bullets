# API reference

Handlers: `app/server/api/*.ts`. Registry: `app/server/api/index.ts`. Types: `app/types.ts`.

Reads (`GET`/`HEAD`) allow signed-out access unless noted.
Writes need sign-in, exact origin, and no query string. Failures return `401`, `403`, or `400`.
Unknown paths return `404`. Unsupported methods on known paths return `405`.
The checks of a write come before `405`: another origin gets `403`, a query string `400`, and no sign-in `401`.

The Worker applies address quotas of 120 requests each minute. An address is one IPv4 address or one IPv6 `/64` network.
Each of these kinds of requests has its own quota: `/api/auth/*`, WebSocket connections, writes, and private reads.
Private reads are `/api/admin*`, `/api/account/export`, and `/api/stream-reports*`. Other reads use no address quota.

Requests above the quota get `429` with `Retry-After: 60`.
A path with malformed percent-encoding returns `400`.

Errors return `{error, code?, details?}` with the HTTP status. `error` is an English message.
`code` is a stable reason. `details` is an optional `Record<string, string>` with values for that code.

The client translates a known code. A `423` or `429` without a known code gets a status message.
For other errors without a known code, English shows `error`. Other languages show a status message.
English also shows `error` for `step_up_required` and `other_key_required`.

## Changed response shapes

| Type or route | Contract |
| --- | --- |
| `Viewer` | `avatarPreset: number \| null` (0-17. Null defaults to 14), `locale: Locale \| null`, `displayPrefs: DisplayPrefs \| null`. |
| `Streamer` | `logo: string \| null`, `isOfficial: boolean`, `status: "active" \| "frozen" \| "suspended"`, `statusReason`, `handleChangedAt`. Only owners receive both last fields. Administrators also receive the reason. Others receive null. |
| `Entry` | Ideas `status`: `review`, `planned`, `progress`, `shipped`, `declined`, or null. `statusReason`. Comment counts exclude removed placeholders. |
| `Comment` | `removed: boolean`. Removed parents keep replies with empty `author`, `authorId`, and `text`, null `avatar`, and zero `likes`. Render "Comment removed" without like, report, or delete controls. |
| Moderated-page writes | `423` with the code `page_frozen` or `page_suspended`. Suspended pages return `404` to users other than owners and administrators. |
| Blocked or restricted writes | `403` with the code `blocked_on_page` or `account_restricted`. See [Moderation of accounts](#moderation-of-accounts). |
| `GET /api/streamers` | Official pages first. Suspended pages excluded. `query` matches name or handle, at most 60 characters. Send `nextCursor` back as `cursor`, including forms such as `1.handle`. |
| `GET /@handle`, `/api/streamers/:handle`, `/api/entries/:id` | Suspended pages return `404` except to owners and administrators. |
| `GET /@handle/overlay`, `/api/live/:handle` | Suspended pages return `404` to everyone. |

## New endpoints

| Endpoint | Body | Response |
| --- | --- | --- |
| `PATCH /api/profile` | `{name?, avatarPreset?: 0..17 \| null}`. At least one field | `{viewer}` |
| `PATCH /api/me/locale` | `{locale: Locale \| null}` | `{locale}` |
| `PATCH /api/me/keep-original` | `{locales: Locale[]}`. Replaces the saved list. Content in these languages shows in its original text. | `{locales}` |
| `PATCH /api/me/preferences` | Complete `DisplayPrefs`. Replaces saved preferences. Debounce by 1 s. | `{preferences}` |
| `PATCH /api/streamer` | `{name?, about?, handle?, logoMode?: "profile" \| "logo"}`. At least one field | `{streamer}` |
| `PUT /api/images/logo` | PNG, JPEG, or WebP body with `Content-Type`. At most 5 MB | `{url}` |
| `DELETE /api/images/logo` | None | `{logo: null}` |
| `GET /api/entries/:id/comments?view=thread` | `sort`, `cursor` query parameters | `{comments: CommentThread[], nextCursor}`. Paged parents, each with its 2 oldest replies of any depth, `replyCount` and `earlierReplies: 0`. A reply keeps `parentId` and has `parentAuthor`. The name is empty for a removed parent |

- Handle changes need 30 days. Early changes return `409` with the code `handle_cooldown`.
  `details.retryAt` is the ISO timestamp of the next allowed change.
- Old page and overlay links stop working without redirects. Warn before saving.
- `logoMode: "profile"` and logo deletion remove uploads. `logoMode: "logo"` needs an upload or returns `400`.
- Uploaded `avatar` takes precedence over a preset. Selecting a preset does not remove the upload. The profile dialog handles that choice.

## Phase 3 changes

| Endpoint | Body | Response |
| --- | --- | --- |
| `POST /api/streamer` | `{handle, name, about}` | `{streamer}` for approved accounts or administrators. Second profiles return `409` |
| `DELETE /api/images/avatar` | None | `{avatar: null}`. Shows preset or default afterward |
| `GET /api/me` | None | `signInProvider`: `"google"`, `"tiktok"`, `"twitch"`, `"instagram"`, or null. Owner `support: {links, visible, card}`, otherwise null |

- The API no longer supports `POST /api/profile` or `/api/account`. Use streamer creation and update and profile update routes.
- `Streamer.ownerAvatarPreset` is `number | null`. Picture priority: logo, uploaded owner avatar, owner preset, preset 14.
- `/settings` redirects `302` to `/streamers?dialog=profile`.
- Account dialogs use `?dialog=profile`, `host`, `data`, or `page` over the current page.
- Directory `?intent=suggest` opens topic creation or sign-in. `?intent=discuss` opens the top topic's discussion.
- Applications hide TikTok and Instagram placeholder emails: `{id}@tiktok.invalid` and `{id}@instagram.invalid`.

## Phase 4 changes

| Endpoint | Body | Response |
| --- | --- | --- |
| `GET /api/streamers/:handle/events?from&to` | No body. UTC-millisecond bounds, at most 200 days apart | `{events: StreamEvent[], serverNow}`. Overlapping streams, oldest first, at most 500 |
| `POST /api/events` | `{title, notes?, date, time, tz, durationMin, platform, url, repeatDays?, repeatUntil?, topicIds?}` | `{event}` for the first stream. Owner only |
| `PATCH /api/events/:id` | `{action: "edit", scope: "one" \| "following", ...}`, `{action: "cancel"}`, `{action: "hide"}`, `{action: "show"}`, or `{action: "replay", vodUrl}` | `{event}` |
| `DELETE /api/events/:id` | Optional `{scope: "one" \| "following"}` | `{deleted: true}` |
| `GET /@handle/schedule.ics` | None | `text/calendar`, `Cache-Control: public, max-age=300`. Suspended pages return `404` |
| `PUT /api/community-cards` | `{cards: [{icon, title, body, buttonLabel, buttonTarget}]}`. At most 8 | `{cards}`. Replaces the list atomically |
| `PUT /api/support-links` | `{links: [{kind, label, url}], visible, card}`. At most 4 links | `{links, visible, card}` |

- `date`: `YYYY-MM-DD`. `time`: `HH:MM`. `tz`: IANA zone.
- Weekly `repeatDays` uses bit 0 for Sunday. The server includes `date`'s weekday. `repeatUntil` is optional.
- Each occurrence gets a row, generated 12 weeks ahead and extended hourly. Local times survive daylight-saving changes.
- `StreamEvent.status`: `scheduled`, `live`, `ended`, or `cancelled`. Cancellation keeps the stream and sets calendar `STATUS:CANCELLED`.
- `StreamEvent.hidden`: the owner took the stream off the schedule with `hide`. Only the owner gets such a stream. The calendar feed, the overlay and the chatbot do not show it. `show` puts it back. A stream from a connected channel keeps the mark after a new schedule read.
- `scope: "following"` replaces this and later series occurrences. `"one"` changes only this occurrence.
- Card targets: `tab:topics`, `tab:polls`, `tab:schedule`, `tab:about`, `tab:community`, or HTTPS.
- Unsaved pages show two default cards. First save stores the visible cards.
- Support URLs need HTTPS and the provider domain. Kind `other` accepts public hosts and needs `label`. Other kinds ignore it.
- Official-page ideas use `category`: `feature`, `bug`, `design`, `a11y`, or `lang`. Initial status is `review`.
- The server rejects untouched bug templates. Authors can delete ideas only during `review`.
- `GET /api/streamers/:handle` accepts an Ideas `status` filter.
- `Entry.reported` and `Comment.reported` show the viewer's open report. Show "Reported" without another Report button.

## Channel connections

| Endpoint | Body | Response |
|---|---|---|
| `GET /api/channels` | none | `{channels: [{platform, available, connection, capabilities, support, posting, moderation}]}` for the owner's page. `posting` is the [chatbot](chat-bot.md#permissions) state: `off`, `ready`, `reconnect`, or `paused`. `moderation` is the state of [moderation in Live chat](chat-bot.md#moderation), with the same values. `connection` is null or `{displayName, status, code, connectedAt, lastEventAt, updatedAt}`. `updatedAt` is when the status or its code last changed. `support` is true when the connection reads support events. It is false without a connection, without the scopes for the support events, and after the provider refused them. The answer never holds tokens or the scopes that a connection has. |
| `POST /api/channels/:platform/connect` | `{}` | `{authorizeUrl}`. The browser then goes to the provider. The address asks for the scopes of chat and of support events: for Twitch, three more scopes. When the chatbot posts on the platform, it also asks for the scope to post. When moderation is on for the platform, it also asks for the scopes of moderation. |
| `POST /api/channels/:platform/reconnect` | `{}` | `{authorizeUrl}`. The connection row stays. The address asks for the same scopes as a connect. |
| `DELETE /api/channels/:platform` | none, or `{}` | `{revoked}`: true when the provider confirmed the revoke. `404` when the page has no connection for the platform. `409` (`channel_conflict`) when the row changed during the disconnect. A reconnect replaced it, or another disconnect or the expiry job removed it. |
| `GET /api/chat-bot` | none | The [chatbot settings](chat-bot.md) of the owner's page: `{v, platforms: {twitch, youtube, kick}, builtins: {topic, poll, schedule}, custom, timers, timersOnYoutube, moderation: {twitch, youtube, kick}, filters: {words, links, repeats, caps}, blockedWords}`. Each built-in command is `{enabled, cooldownSec}`. Each [filter](chat-bot.md#automatic-filters) is `{enabled, action: "delete" \| "timeout", durationSec}`. `blockedWords` holds `true` under each blocked word. `aiCheck` is the [AI check](chat-bot.md#ai-check): `{enabled, mode: "hide" \| "timeout", holdMs, categories: {violence, sexual, harassment, spam}}`. It is off by default. A message about suicide or self-harm is never a violation and has no setting. `holdMs` is 500 to 3000. `custom` holds `{name, reply, enabled, cooldownSec}` and `timers` holds `{message, intervalMin, enabled}`, each under its id. No row gives the defaults: posting off, and no custom command or timer. |
| `PATCH /api/chat-bot` | a JSON merge patch of the changed fields, for example `{builtins: {poll: {cooldownSec: 45}}}`, `{custom: {a1b2: {name: "rules", reply: "Be kind"}}}`, `{timers: {t9x: null}}`, or `{blockedWords: {"bad word": true}}` | The saved settings. The server merges the change with the stored settings, so a field or an item that the body does not name keeps its value. A new id adds an item, and `null` deletes it. An id is a lowercase letter, then up to 15 lowercase letters or digits. `cooldownSec` is a whole number from 5 to 600. Some results give `400` and change nothing. These are more than 20 commands, 5 timers, or 50 blocked words, a name of another command, and a text that starts with `!`, `！`, or `/`. A blocked word that is not in its stored form also gives `400`. The stored form has lowercase NFKC words of letters, digits, and marks, with one space between them, and up to 40 characters. Unknown fields give `400`. A frozen page gives `423`. Saves that meet three times give `409`. The ingest object of the page reads the settings again at once. |
| `POST /api/chat-bot/moderate` | `{platform, action: "delete" \| "timeout" \| "ban", messageId, userId, durationSec?}` | `{result: "done"}`. A [moderation in Live chat](chat-bot.md#moderation) as the owner's account. `durationSec` is only for a timeout: 60, 600, 1800, 3600, 7200, or 86400. `messageId` is optional for a timeout and a ban, for example from the [naughty list](chat-bot.md#naughty-list). A ban takes the viewer off the naughty list. `userId` is a number on Twitch and Kick and a channel ID on YouTube. Other fields give `400`. A refusal has a `moderation_*` code. `409` is for off, reconnect, paused, no live chat, and a refusal of the platform. `429` comes after a 429 of the platform, and `400` is for an own message. `404` is for a message that the platform no longer has. `502` and `503` mean that it cannot run. A frozen page gives `423`. It counts as a write of the owner. |
| `POST /api/chat-bot/release` | `{platform, messageId}` | `{result: "done"}`. "Not a problem" for a message that the [AI check](chat-bot.md#ai-check) flagged. The ingest object takes the flag off, and the overlays can show the message. The violation record becomes `released`. Other fields give `400`. `502` and `503` mean that it cannot run. A frozen page gives `423`. It counts as a write of the owner. |
| `GET /api/chat-bot/naughty-list` | none | `{chatters: [{platform, userId, name, counts, total, timeouts, lastSeen, recommendBan}]}`. The [naughty list](chat-bot.md#naughty-list): the viewers with violations of the AI check in the last 90 days, at most 200. `counts` has the violations of each category. `recommendBan` is true from 3 violations. The list is information only. Only the owner reads it. A read from another site gets `403`. |
| `GET /channels/callback/:platform` | provider query | A redirect to `/tools?view=channels&channel=<platform>&result=<code>`. |
| `GET /api/activity/:handle` | WebSocket upgrade, optional `key`, optional `characters=1` | The activity feed. Only the current overlay key or the signed-in owner can connect. With `characters=1` the socket also gets the character playground frames. `400` for another `characters` value or another parameter. `426` without a WebSocket upgrade, `403` without a key or owner session. A wrong or revoked key gets a socket that the server closes at once with the code `4403`. `404` for a missing or suspended page, `503` while the `CHANNELS_OFF` secret exists. |
| `POST /hooks/twitch`, `POST /hooks/kick` | signed provider webhook | `204`, or `200` with the challenge for a Twitch subscription check. `410` for a signed Twitch notification of an unknown channel. Twitch counts it as a failed delivery. It revokes the subscription after repeated failures. `403` for a bad signature or an old timestamp. `413` for a large body. `429` when an address with too many forged webhooks reaches the per-address limit. `503` when the server cannot check the webhook. |
| `POST /hooks/tips/:service/:key` | a signed notification of a [tip service](tip-services.md): a Ko-fi form or Buy Me a Coffee JSON | `200` for a tip, a refund, a known notification, a test event, and an event type that version 1 does not use. A test event of a Buy Me a Coffee donation plays the test alert of a tip. `:service` is `kofi` or `bmc`. `400` for a bad payload or a query. `401` for a bad signature or token, or a connection without a saved secret. `404` for an unknown service or URL. `405` for a method other than `POST`. `413` for a body over 64 KiB. `429` when the URL or the address reaches its limit. `503` when the event of a new tip does not reach the page. The service then sends the notification again. |

- `:platform` is `twitch`, `youtube` or `kick`.
- A connect of a platform without a connection and a disconnect need a session from the last 10 minutes. Otherwise
  they answer `403` with the code `reauth_required`. A connect or reconnect of a connected platform needs no recent
  session. The writes count against the content quota of 6 changes each minute.
- A connect and a reconnect answer `423` for a frozen or suspended page. A disconnect works on a frozen page too.
- A platform without credentials answers `503` with the code `platform_unavailable`.
- The callback result is `connected`, `denied`, `state_invalid`, `session_mismatch`, `channel_taken`,
  `disconnect_first`, `scope_missing`, `support_denied`, `chat_denied`, `account_missing` or `failed`.
- `account_missing` means that the Meta login gave no Instagram professional account with a linked Facebook Page.
- `instagram` is a platform of these routes only for an administrator, or when `INSTAGRAM` is `on`. For any other
  account, the list has no Instagram card without a connection, and a connect answers `503` with
  `platform_unavailable`.
- `support_denied` means that the channel reads chat. The provider did not give the permissions for
  support events, or it refused their subscriptions. A reconnect tries again.
- `chat_denied` means that the channel reads chat, but the provider did not give the permission to post or to
  moderate that the chatbot asked for. A reconnect tries again.
- No route turns support events on or off. Each connected channel reads them.
- See [Channel connections and activity](channel-connections.md) for the event contract and the limits.

## Tip services

See [Tip services](tip-services.md#owner-setup).

| Endpoint | Body | Response |
| --- | --- | --- |
| `GET /api/tips` | none | `{tips: [{service, available, connection}]}` for the page of the owner. `connection` is null or `{secretSaved, connectedAt, updatedAt}`. |
| `POST /api/tips/:service/connect` | `{}` | `{url, tip}`. `url` is the webhook URL `<origin>/hooks/tips/:service/:key`. Only this answer has it. `409` (`tip_connected`) when the page has the service. |
| `POST /api/tips/:service/rotate` | `{}` | `{url, tip}` with a new key. The old URL stops at once. Only this answer has the new URL. |
| `PUT /api/tips/:service/secret` | `{secret}` | `{tip}`. The server encrypts the secret and saves it. A new secret replaces the old one at once. |
| `DELETE /api/tips/:service` | none, or `{}` | `{tip}` with `connection: null`. The URL stops at once, and the secret goes with the row. The ledger entries stay. |

- `:service` is `kofi` or `bmc`.
- `tip` is the state of the service after the change, as in `GET /api/tips`.
- No answer has the key alone, the hash of the key, or the secret. The secret is write-only.
- `secret` is the Ko-fi verification token or the Buy Me a Coffee signing secret.
  It has 8 to 256 printable ASCII characters, without spaces.
  Another value gives `400` with the code `tip_secret_invalid`, before the quota counts.
- `available` is false when the server has no valid `CHANNEL_TOKEN_KEYS`.
  Then a save of a secret answers `503` with the code `tip_unavailable`.
- A rotate, a save, and a disconnect of a service without a connection answer `404` with the code `tip_not_connected`.
- The writes need a session from the last 10 minutes. Otherwise they answer `403` with the code `reauth_required`.
  They count against the content quota of 6 changes each minute.
- A connect, a rotate, and a save answer `423` for a frozen or suspended page. A disconnect works on a frozen page too.
- Each change writes an audit row with the service and the owner: `tip_connected`, `tip_url_rotated`, `tip_secret_saved`, or `tip_disconnected`.
  The row has no key, no hash, and no secret.
- Other errors: `400` for an invalid body or a query, `401` without sign-in, `403` from another site, and `404` without a streamer page.

## Overlay layers

| Endpoint | Body | Response |
| --- | --- | --- |
| `GET /api/overlay` | - | `{overlay, data, handle}`. The `OverlayState` of the page of the signed-in owner, and the polls, topics, and cards for the pickers. `data` also has the comments of the topic card. See [Replies on stream](#replies-on-stream). |
| `POST /api/overlay` | `{action: "layers", write?, orientation?, chat?: {enabled?, hideCommands?, backgroundOpacity?}, characters?: {enabled?, timeout?, max?}, items?: {poll?, topic?, next?, message?, card?, support?}, camera?: {enabled?, style?, border?, radius?}, alerts?: {enabled?, rules?}, goal?: {enabled?, title?, counts?, target?}, cells?: {horizontal?, vertical?}, twitchOnly?: {horizontal?, vertical?}}` | `{overlay}`. The whole new `OverlayState`, with `layers` |
| `POST /api/overlay` | `{action: "showResults", on: boolean}` | `{overlay}`. The whole new `OverlayState`, with `showResults` |
| `POST /api/overlay` | `{action: "message", text, style: "info" \| "hype", hideAfter?}` | `{overlay}`. The whole new `OverlayState`, with `message`, `messageStyle`, `messageHideAfter`, and `messageUntil` |
| `POST /api/overlay` | `{action: "chatTest", on: boolean}` | `{overlay}`. The whole new `OverlayState`, with `chatTestUntil` |
| `POST /api/overlay/key` | `{output?: "horizontal" \| "vertical"}` | `{url}`. A new private link for one output of the page of the signed-in owner. The old link of that output stops immediately. The link of the other output stays. Without `output`, the output is `horizontal`. |
| `POST /api/overlay/key/show` | `{output?: "horizontal" \| "vertical"}` | `{url}`. The current private link of one output, or `null` when the server kept no key for it. Only the owner can read it. |
| `POST /api/overlay/ranges` | `{}` | `{ok: true}`. The server compares the automatic time ranges of the replies with the stream of the page. Only the owner of a page can send it. A body with a field returns `400`. See [Replies on stream](#replies-on-stream). |
| `POST /api/overlay/characters` | `{op: "status" \| "test" \| "stopTest" \| "pause" \| "resume" \| "reset" \| "clear" \| "round" \| "stopRound"}` or `{op: "remove", id}` | `{paused, testEndsAt, round}`. The state of the character playground |
| `GET /@handle/overlay?key&layer&poll` | Optional `layer`: `content`, `chat`, or `characters`. Optional `poll`: a poll ID | The overlay page of one output. The key gives the output: horizontal or vertical. Without a key, the page shows the horizontal output. With a wrong or replaced key, the page shows only a notice that the link is no longer valid. Without `layer`, it shows the composition. With `layer`, it shows that part alone. An unknown value shows an empty page. |

- The overlay shows only the layers on the grid: `chat`, `characters`, the content layers, and `camera`.
  The content layers are `poll`, `topic`, `next`, `message`, `card`, and `support`. Each content layer shows one content source.
  A layer is on stream in an output when it has a cell in the orientation of that output and its `enabled` value is `true`.
- The grid also has the `alerts` layer and the `goal` layer. The API saves their cells and their settings.
  The overlay shows them, and the editor has them in the group **Recognition**.
  See [Alerts layer](overlay-composition.md#alerts-layer) and [Goal layer](overlay-composition.md#goal-layer).
- `orientation` is `horizontal` (a grid of 32 × 18 cells) or `vertical` (18 × 32 cells). A cell is 60 pixels.
  It is the output that the editor shows. Each output has its own link, and OBS can show the two outputs together.
  See [Outputs](overlay-composition.md#outputs).
- Each orientation in `cells` holds `{chat?, characters?, poll?, topic?, next?, message?, card?, support?, camera?, alerts?, goal?}`.
  Each value is a cell rectangle `{c, r, w, h}` of whole cells, or `null`. With `null`, the layer is not on the grid.
  `c + w` is at most the number of columns, and `r + h` is at most the number of rows.
- Each value in `items` holds the settings of one content layer: `{enabled?, ref?, backgroundOpacity?, qr?}`.
  - `ref` is the ID of a poll, a topic, or a Community card of the page. An unknown ID returns `404`.
    A `poll` layer with `ref: null` shows the latest active poll. A `card` layer with `ref: null` shows the first card.
    `next`, `message`, and `support` accept only `ref: null`.
  - `backgroundOpacity` has the same values as `chat.backgroundOpacity`. It applies to the card background of the layer.
  - `qr` shows a QR code in the card of the layer. A viewer scans it to open the public page of the item.
    The `message` layer accepts the value and never shows a code.
    See [QR code](overlay-composition.md#qr-code).
  - The `topic` layer also takes `comment`, `commentText`, `commentLocale`, and `replying`.
    Each other content layer refuses these fields with `400`.
    - `comment` is the ID of a top-level comment of the topic of the layer, or `null`. With `null`, the card shows the topic.
      A removed comment, a reply, and a comment of a different topic return `404`. A new `ref` sets `comment` to `null`.
    - `commentText` is `original` or `translated`. `commentLocale` is the language of the translation, or `null`.
    - `replying: false` ends the time range of what the card shows. `replying: true` asks for a new range.
      A new `ref`, a new `comment`, and a card that the owner shows again set `replying` to `true`.
    - See [Replies on stream](#replies-on-stream).
  - A change that puts a topic on stream also credits the author of the topic, while the alerts layer is on stream.
    The answer does not wait for the credit. See [Topic credit](channel-connections.md#topic-credit).
- `twitchOnly` has one boolean for each output. With `true`, that output shows chat and characters from Twitch only.
  The default is `false`: the merged chat. See [Twitch chat only](overlay-composition.md#twitch-chat-only).
- `camera` is the camera frame: a frame with a clear window. It has `enabled`, `style`, `border`, and `radius`.
  - `style` is `plate`, `line`, `double`, `glow`, or `corners`. The default is `plate`.
  - `border` is the width of the frame in design pixels: an even integer from 2 to 40. The default is 16.
  - `radius` is the radius of the corners in design pixels: a multiple of 4 from 0 to 80. The default is 44.
  - Other values return `400`. See [Camera frame](overlay-composition.md#camera-frame).
- `alerts.rules` holds the rules of the alerts: `{follow?, subscription?, gift?, bits?, paid?, raid?, topic?}`.
  - Each rule is `{min?, banner?, chat?, character?}`. The three switches are booleans.
  - `min` is the amount where the alert starts: a whole number from 1 to 1,000,000.
    Only `gift`, `bits`, and `raid` accept `min`. A `min` on a different rule returns `400`.
  - A body changes only the fields of the rules that it names.
  - See [Alerts and the goal](channel-connections.md#alerts-and-the-goal) for the rules and their defaults.
- `goal` holds the settings of the goal.
  - `title` is the title on stream: one line of at most 60 characters. It can be empty. The API keeps the spaces at its ends.
  - `counts` is `subs`, `follows`, `bits`, `kicks`, `chatters`, or `votes`.
  - `target` is a whole number from 1 to 10,000,000.
- `chat.backgroundOpacity` is the opacity of the message cards in percent: an integer from 0 to 100 that is a multiple of 5.
  Other values return `400`. See [Message background](overlay-composition.md#message-background).
- The minimum size is 4 × 3 cells for `chat`, 6 × 3 for `characters`, 4 × 2 for each content layer, and 3 × 2 for `camera`.
  It is 4 × 2 cells for `alerts` and 4 × 1 cell for `goal`.
- After the merge, no two layers can overlap in an orientation. A layer without a cell does not count.
  The `characters` layer is the exception: its cell can overlap the other layers.
  A layer with a cell counts also while its `enabled` value is `false`.
- The stored layers have a limit of 4000 characters. The server stores only the cells and the settings that are not the defaults.
  A change that goes above the limit returns `400`. The values that the API accepts stay below the limit.
- `write` is `{writer, seq}`. `writer` is a random ID of 8 to 64 letters, digits, `_` or `-`. `seq` is a positive integer.
  The server keeps the largest applied `seq` of each of the last 8 writers. It ignores a change with a `seq` that is not larger than the kept `seq` of its `writer`.
  The server then answers `200` with the current state and does not notify the overlay pages. A change without `write` always applies.
- The body changes only the fields that it names. The API merges each field into the saved layers.
  Thus send only the fields that you change. Unknown fields return `400`.
- The change goes live at once. Overlay pages get the new `layers` through the live room.
- `showResults` shows (`on: true`) or hides the results of the poll in the poll layer.
- `message` saves the text and the style of the message banner. The text has at most 120 characters on one line.
  The public overlay state has the text only while the `message` layer is on stream.
- `hideAfter` is the time of the banner on stream: `0`, or an integer from `5` to `86400` seconds (24 hours).
  `0` lets the banner stay. Each other value returns `400`: the API does not change a value to a valid one.
  Without `hideAfter`, the saved time stays.
- The server sets `messageUntil` to the server time plus `messageHideAfter` when the banner comes on stream.
  The banner is on stream while it has a text and the `message` layer is on stream.
  Each `message` action starts the time again. Each other action keeps `messageUntil`.
  `messageUntil` is `0` while the banner is off stream, has no text, or has no time.
- `chatTest` with `on: true` sets `chatTestUntil` to the server time plus 60 seconds. With `on: false` it sets 0.
  `on: true` returns `400` when the chat layer is off stream. `on: false` always applies.
  A `layers` action that takes the chat layer off stream also sets `chatTestUntil` to 0.
  Overlay pages get the value through the live room. A time in the past means no test.
- `characters.timeout` is the time in seconds without chat before a character walks out. It is a whole number from 10 to 600. The default is 60.
- `characters.max` is the maximum number of characters on screen. It is a whole number from 5 to 40. The default is 40.
- Each `layers` action and each `chatTest` action with `on: true` counts against the write quota of 60 changes each minute.
- `POST /api/overlay/characters` controls the character playground of the page:
  - `status` changes nothing. It only returns the state.
  - `test` starts the characters test for 5 minutes, or starts it again. It also ends a pause.
    It returns `400` when the saved characters layer is off stream.
  - `round` starts a bridge round, or starts it again. It also ends a pause.
    It returns `400` when the saved characters layer is off stream. `stopRound` ends the round without a result.
    See [Bridge round](characters.md#bridge-round).
  - With the saved characters layer off stream, the playground keeps nothing. Then each operation returns `{paused: false, testEndsAt: null, round: null}`, and `remove` returns `404`.
  - `stopTest` stops the test. `pause` and `resume` stop and start the playground. `reset` removes all characters and all builds. `clear` removes all builds and keeps the characters.
  - `remove` removes the character with the frame `id`. It returns `404` when no character has that `id`.
  - `testEndsAt` is the server time at which the test ends, or `null` when no test runs.
  - While a bridge round runs or shows its result, `round` has `{laid, need, seconds, result}`. Without a round, it is `null`.
    `result` is `won`, `lost`, or `null` while the round runs.
  - `test`, `round`, `reset`, `clear`, and `remove` count against the write quota. The other operations do not.
  - It returns `503` while the `CHANNELS_OFF` secret exists, when the deployment has no `CHANNEL_INGEST` binding, or when the playground cannot answer.
- The action changes the streamer page of the signed-in user. A user who does not own a page gets `404`.
- Errors: `400` for an invalid body, a cell outside the grid, or overlapping layers, `401` without sign-in, and `403` for another origin.
  Also `404` without a streamer page, `409` when concurrent saves conflict, `423` for a frozen or suspended page, and `429` above the quota.
- `OverlayState` and `OverlayPublic` are `{showResults, message, messageStyle, messageHideAfter, messageUntil, layers, chatTestUntil, revision}`.
  `OverlayPublic` is what the overlay page and the live room get. Its `message` is empty unless the `message` layer is on stream.
  Its `message` is also empty after `messageUntil`, so a page that opens late gets no text.
- `layers` is `{orientation, chat: {enabled, hideCommands, backgroundOpacity}, characters: {enabled, timeout, max}, camera: {enabled, style, border, radius}, alerts: {enabled, rules}, goal: {enabled, title, counts, target}, items, cells: {horizontal, vertical}, twitchOnly: {horizontal, vertical}}`.
  Each orientation in `cells` is `{chat, characters, poll, topic, next, message, card, support, camera, alerts, goal}`. Each value is a cell or `null`.
  `items` holds `{enabled, ref, backgroundOpacity, qr}` for each content layer.
  Missing, unknown, or incorrect stored fields take the defaults. Reads never fail because of a stored `layers` value.
  No layer has a cell by default. Chat and characters are off by default, `hideCommands` is on, and `backgroundOpacity` is 100.
  `hideCommands` applies to the chat layer and to the chat of the owner in **Live Studio** and in the OBS dock.
  The defaults of a content layer are `enabled: true`, `ref: null`, and `backgroundOpacity: 100`. `poll` has `qr: true`. The other content layers have `qr: false`.
- `alerts` and `goal` are off by default. `alerts.rules` always has each of the seven rules, and each rule has its four fields.
  A rule that does not accept `min` has `min: 1`.
  The defaults of `goal` are an empty `title`, `counts: "subs"`, and `target: 25`.
  The live room sends `layers` to each viewer. Thus the title of a goal is public when the API saves it, also while the layer is off stream.
- With the `poll` parameter, the overlay page shows that poll in the poll layer, and no other content layer.
  A poll ID that the page does not have returns `404`.
- The API has no `preview`, `take`, or `layout` action now. Each of them returns `400`.
  The state has no `air`, `preview`, `position`, `size`, or `instant` value now.
  To show a source, put its layer on the grid with a `layers` action. To hide it, set `enabled` to `false` or its cell to `null`.
  The server converts saved state from before this change by itself.
  See [State from before the overlay studio](overlay-composition.md#state-from-before-the-overlay-studio).
- See [Overlay composition and merged chat](overlay-composition.md) for the layers, the URLs, the test, and the chat limits.

## Overlay layouts

Each output of the overlay has its own layouts, and one of them is on stream.
See [Layouts](overlay-composition.md#layouts).

| Endpoint | Body | Response |
| --- | --- | --- |
| `GET /api/overlay` | - | The response also has `layouts`: `{horizontal, vertical}`, each with `active` and `saved` |
| `POST /api/overlay/layouts` | `{action: "select", output, id, keep}` | `{overlay, layouts}`. The layout `id` is on stream |
| `POST /api/overlay/layouts` | `{action: "create", output, name, from: "empty" \| "current", keep}` | `{overlay, layouts}`. A new layout of the streamer is on stream |
| `POST /api/overlay/layouts` | `{action: "rename", output, id, name}` | `{overlay, layouts}` |
| `POST /api/overlay/layouts` | `{action: "delete", output, id}` | `{overlay, layouts}` |
| `POST /api/overlay/layouts` | `{action: "reset", output}` | `{overlay, layouts}`. The preset on stream has the cells that it comes with |

- `output` is `horizontal` or `vertical`.
- `id` is the ID of a layout of the streamer, or the ID of a preset: `preset:chatting`, `preset:gameplay`, or `preset:vertical`.
  A preset of the other output returns `404`.
- `active` is the ID of the layout on stream, or `null` when the layout on stream has no saved copy.
- `saved` holds `{id, name, cells}` for each layout of the streamer, and for each preset that the streamer used.
  The cells of the layout on stream are in `overlay.layers.cells`. Its `cells` in `saved` can be old.
- `name` and `keep` are one line of 1 to 40 characters.
  `keep` is the name for a layout on stream that has no saved copy: it then becomes a layout of the streamer.
- Each output can have 8 layouts of the streamer. One more returns `400` with the code `layout_limit`.
- The server refuses to delete the layout on stream (`400`), to rename a preset (`400`), and to reset when no preset is on stream (`400`).
- `select`, `create`, and `reset` change the layers. Overlay pages get the new `layers` through the live room, without a reload.
- Each action increases `overlay.revision`, and the live room sends the new revision. Another open tab of the owner then loads the layouts again.
- Only the owner of the page can use these endpoints. Unknown fields return `400`.

## Alert controls

The alert host of the page plays the alerts on stream. See [Alert host](channel-connections.md#alert-host).

| Endpoint | Body | Response |
| --- | --- | --- |
| `POST /api/overlay/alerts` | `{op: "status"}` | `{at, muted, current, waiting, goal}`. The state of the alerts. This control changes nothing. |
| `POST /api/overlay/alerts` | `{op: "test", kind?}` | The state. A sample alert plays. |
| `POST /api/overlay/alerts` | `{op: "mute", on: boolean}` | The state. With `on: true`, no alert plays. |
| `POST /api/overlay/alerts` | `{op: "skip"}` | The state. The alert on stream ends, and the next alert starts. |
| `POST /api/overlay/alerts` | `{op: "replay", id}` | The state. The alert of one support event plays again. |
| `POST /api/overlay/alerts` | `{op: "goalReset"}` | The state. The count of the goal starts again at 0. |

- The state has the fields of the `alerts` message of the activity socket, without `type`:

| Field | Value |
| --- | --- |
| `at` | The server time of the state, in milliseconds |
| `muted` | `true` while the mute is on |
| `current` | The view of the alert on stream, or `null`. Its `endsAt` is the server time when the banner goes. |
| `waiting` | The number of alerts in the line |
| `goal` | `{counts, value, startedAt}`: the count of the goal. `null` when the goal layer has no place on a grid. |

- See [Alerts and the goal](channel-connections.md#alerts-and-the-goal) for the fields of a view.
- `kind` is `follow`, `subscription`, `gift`, `bits`, `super_chat`, `tip`, `raid`, `topic`, or `anonymous`. Without `kind`, the test is a `gift`.
  `anonymous` is a gift from a supporter who asked for no name.
- `id` is the `id` of a support event of the activity feed, with 1 to 160 characters.
  The server replays only an event that it still keeps: the newest 50 support events of the last 10 minutes.
  A replay of a topic credit reads the Twitch sign-in of the author again. See [Topic credit](channel-connections.md#topic-credit).
- The credit of a featured topic is an internal operation. This endpoint and the dock endpoint refuse it with `400`.
- `mute` with `on: true` stops the alert on stream immediately and removes each alert from the line.
  While the mute is on, a support event makes no alert. After `on: false`, no alert from the muted time plays.
  The muted state stays until the owner changes it.
- A test and a replay add no support event, and no page gets an `event` message for them. They do not use `min` of the rule.
  They never change the count of the goal.
- `goal.counts` is the `counts` value of the goal layer. `goal.value` is the count. `goal.startedAt` is the server time when the count started.
  See [Goal count](overlay-composition.md#goal-count).
- `goalReset` sets `goal.value` to 0 and `goal.startedAt` to the server time. An event from before that time does not count.
- `test`, `replay`, and `goalReset` count against the write quota of 60 changes each minute. `status`, `mute`, and `skip` do not.
  Thus the owner can always read the state and stop the alerts.
- Only the owner of the page can use this endpoint. Unknown fields return `400`.
- `{op: "count", key}` is not a control. This endpoint and the dock endpoint refuse it with `400`.
  Only the API sends it to the alert host, after a poll vote or a new topic. See [Votes for the goal](channel-connections.md#votes-for-the-goal).
- A refusal of the alert host has a code:

| Status | Code | Cause |
| --- | --- | --- |
| `400` | `alerts_off_stream` | A test or a replay, and the saved alerts layer is not on stream in an output |
| `400` | `goal_off` | `goalReset`, and the saved goal layer has no place on a grid |
| `404` | `alert_gone` | A replay of an event that the server does not keep: the ID is unknown, or the event is older than 10 minutes |
| `409` | `alerts_muted` | A test or a replay while the mute is on |
| `409` | `alerts_unwatched` | A test or a replay while no overlay page, no **Streamer tools** page, and no dock is open |
| `409` | `alert_rule_off` | A test or a replay, and the rule of the alert has its three switches off |
| `409` | `alerts_full` | A test or a replay while 100 alerts wait in the line |
| `503` | `alerts_unavailable` | The alert host cannot read the saved layers, or it cannot answer |

- Other errors: `400` for an invalid body, `401` without sign-in, `403` for another origin, and `404` without a streamer page.
  Also `423` for a frozen or suspended page, and `429` above the quota.
  The endpoint returns `503` while the `CHANNELS_OFF` secret exists, and when the deployment has no `CHANNEL_INGEST` binding.

## OBS dock

See [OBS dock](streamer-tools.md#obs-dock).

| Endpoint | Body | Response |
| --- | --- | --- |
| `POST /api/dock/key` | `{}` | `{url}`. A new dock link for the page of the signed-in owner. The link shows one time. The old link stops immediately. |
| `POST /api/dock/:handle/overlay` | `{action: "showResults" \| "message" \| "layers", ...}` | `{overlay}`. A live control from the dock |
| `POST /api/dock/:handle/poll` | `{id}` | `{id}`. The poll takes no more votes |
| `POST /api/dock/:handle/moderate` | as `POST /api/chat-bot/moderate` | `{result: "done"}`. A [moderation](chat-bot.md#moderation) from the chat of the dock. It counts as a write of the owner |
| `POST /api/dock/:handle/release` | as `POST /api/chat-bot/release` | `{result: "done"}`. "Not a problem" for a flagged message, from the chat of the dock. It counts as a write of the owner |
| `POST /api/dock/:handle/alerts` | `{op: "status" \| "test" \| "mute" \| "skip" \| "replay", ...}` | `{at, muted, current, waiting, goal}`. An alert control from the dock |
| `POST /api/dock/:handle/deck` | `{action: "state" \| "nextTopic" \| "results" \| "closePoll" \| "mute" \| "replayLast"}` or `{action: "offAir", layer}` | `{results, muted}`. A key of the Stream Deck plugin |
| `GET /@handle/dock?key` | - | The dock page. Without the current dock key, the answer is `404`. |

- The four dock endpoints with `:handle` need no session. They need the dock key in the `X-SB-Dock-Key` header.
  A call without the current dock key of that page returns `403` with the code `dock_key`.
- `overlay` takes the same actions as `POST /api/overlay`, with these limits.
  A `layers` action can have only `items`, only for `poll`, `topic`, and `message`, and only the fields `enabled`, `ref`, and `qr`.
  For `topic`, the fields `comment`, `commentText`, `commentLocale`, and `replying` are also possible.
  `chatTest` and each other field return `403` with the code `dock_action`. `alerts` and `goal` are such fields.
  A topic that the dock shows on stream credits its author, as from **Streamer tools**.
- `alerts` takes the same controls as `POST /api/overlay/alerts` and gives the same answers and codes. See [Alert controls](#alert-controls).
  A test and a replay from the dock count against the write quota of the owner.
  `goalReset` returns `403` with the code `dock_action`: only the session of the owner starts the goal again.
- `deck` runs one key of the Stream Deck plugin. The server finds the topic, the poll, or the alert of the key.
  Then it runs the same control as the dock, with the same quota and the same refusals.
  - `state` changes nothing. `results` reveals the results of the poll on stream, or hides them.
    `mute` mutes the alerts, or lets them play again.
  - `nextTopic` puts a topic on stream: the oldest of the 50 newest topics of the page that was never on stream.
    The overlay keeps the time of each feature for 3 days. When each of these topics was already on stream, the server answers `409` with the code `deck_no_topic`.
    When the topic layer has no place on the grid of an output, no topic can go on stream. The server then answers `409` with the code `deck_topic_off_grid`.
  - `closePoll` ends the voting of the poll that the poll layer shows. When that poll takes no votes, or when it is a Mash Battle, the server answers `409` with the code `deck_no_poll`.
  - `offAir` takes the layer `poll`, `topic`, or `message` off air, or the three layers with `all`.
  - `replayLast` plays the newest alert again: the newest support event or topic credit that a replay can still play.
    When the server keeps none, it answers `404` with the code `alert_gone`.
  - The answer is the state of the two toggle keys after the action: `results` is true while the results show on stream.
    `muted` is true while the owner keeps the alerts silent. It is `null` when the server has no activity feed.
- An overlay key is not a dock key. It returns `403`.
- The live room (`/api/live/:handle`) and the activity feed (`/api/activity/:handle`) accept the dock key in `key`.
  A dock then has the seat and the data of the owner.

## Stream reports

See [Stream reports](stream-reports.md#api).

| Endpoint | Body | Response |
| --- | --- | --- |
| `GET /api/stream-reports?before` | - | `{reports, next}`. The reports of the page of the signed-in owner, the newest first, 50 at a maximum |
| `GET /api/stream-reports/:id` | - | One report: its fields, `report: {summary, timeline}`, `polls`, `topics`, `directTips`, and `violations` (`[{platform, userId, name, category, decision, durationSec, createdAt}]`) |
| `GET /api/stream-reports/:id/csv` | - | The report as a CSV file |
| `DELETE /api/stream-reports/:id` | - | `{ok: true}`. The owner deletes one ended report |
| `POST /api/admin/stream-reports/forget` | `{handle, platform, userId}` | `{forgotten}`. Deletes the person key of one viewer of that page |

- Each read needs the session of the owner. A cross-site read gets `403`.
  An account without a page gets `404`. A report of another page gets `404`.
- `next` is the start of the last report, or null. Send it as `before` to get the next reports.
- The owner cannot delete a live report: the answer is `409`. Its recorder writes it again.
- The forget needs an administrator with a fresh step-up.

## Moderation of accounts

See [Moderation](moderation.md).

| Endpoint | Body | Response |
| --- | --- | --- |
| `GET /api/page-blocks?cursor=` | - | `{blocks: PageBlock[], next}`. The blocked accounts of the page of the signed-in owner, the newest first, 100 on each page. Send `next` as `cursor` to get the next page. The last page has no `next` (null) |
| `POST /api/page-blocks` | `{action: "block" \| "unblock", userId, reason?, hide?}` | `{blocked, changed}`. The owner blocks or unblocks an account on the own page. `hide` hides the posts of a blocked account on the page (`true`) or shows them again (`false`) |
| `POST /api/admin/streamers/:id/blocks` | `{action: "block" \| "unblock", userId, reason?, hide?}` | `{blocked, changed}`. An administrator blocks or unblocks an account on a page |
| `POST /api/admin/users/:id/restriction` | `{action: "restrict", reason, note?}` or `{action: "lift", note?}` | `{restricted}`. A repeated action returns `409` with the code `status_changed` |
| `POST /api/admin/reports/translation` | `{targetKind, targetId, reportId?, locale}` | `{translation: {text, from?} \| null}`. The snapshot of the report `reportId` in `locale`. Without `reportId`, the newest snapshot |

- A participation write of a blocked account returns `403` with the code `blocked_on_page`.
  A participation write of a restricted account returns `403` with the code `account_restricted`.
  An `illegal` report and the removal of the own content stay available.
- A block or restriction of the own account returns `400` with the code `cannot_block_self`.
  A block of the page owner returns `400` with the code `cannot_block_owner`.
  A block or restriction of an administrator returns `403` with the code `cannot_block_admin`.
- An account without a page gets `404` from the owner routes.
- `restrict` needs a fresh step-up. The other admin routes need the normal step-up.
- `GET /@handle` loader data has `participation`: `ok`, `blocked`, or `restricted`.
- `ReportItem` has `authorState: {handle, blocked, restricted, pageOwner, admin} | null` and an optional stored `translation`.
  `ReportGroup.streamer.own` is true when the administrator owns the page.
- `POST /api/admin/streamers/:id` accepts `confirmOwnPage: boolean`. A freeze or suspension of the own page without it returns `409` with the code `own_page_confirmation`.

## AI review of posts

See [Moderation](moderation.md#ai-review).

| Endpoint | Body | Response |
| --- | --- | --- |
| `GET /api/held?cursor=` | - | `{items: HeldPost[], next}`. The held posts of the page of the signed-in owner, the newest first, 50 on each page. For an administrator, also the held posts of the official Ideas board. Each item has its `page: {handle, name, official}`. Each item has its stored translation in the language of the owner |
| `GET /api/streamers/:handle/held?entry=&cursor=` | - | `{items: OwnHeldPost[], next}`. The own held posts of the signed-in account on the page, the newest first, 50 on each page. They have no category. Without `entry`, the topics, polls and Mash Battles. With `entry`, the comments and edits of that topic or poll |
| `POST /api/held` | `{action: "approve" \| "remove" \| "block" \| "withdraw", id}` | `{published: {kind, id} \| null}`. The owner approves, removes, or blocks the author. The author withdraws an own held post |
| `POST /api/held/translation` | `{id, locale}` | `{translation: {text, from?} \| null}`. The owner only |

- A create or comment write on `POST /api/streamers/:handle` and an edit on `POST /api/comments` can return `{id, held: true}`. Then the post is not on the page.
- An unknown held post, or a held post of another page, returns `404`.
- A block of a care case (`self_harm`) returns `400`.
- An approval of a post of a blocked or restricted author returns `409` with the code `author_cannot_post`.
- The notification list of the owner can have one row of the kind `held`. Its `id` is the page ID without dashes, and `POST /api/notifications {action: "read", id, read}` marks it.

## Later phases

Overlay, Mash Battle, admin, step-up, and AI-interest handlers now exist in the registry.
For complete route definitions, inspect their modules in `app/server/api/`.
New modules export `ApiRoute[]` through `get()` and `write()` and join `apiRoutes` in `index.ts`.
Streamer-page writes must call `assertStreamerWritable()`.

## Discussion updates

| Route | Input | Result |
| --- | --- | --- |
| `POST /api/streamers/:handle` | `{action: "comment", id, text, parentId?, mentions?}` | `{id}`. New comment or reply. |
| `POST /api/comments` | `{action: "edit", id, text, mentions?}` | `{id}`. Only authors can edit their comments. Removed comments cannot change. An edit that changes the text stores the earlier text. |
| `GET /api/comments/:id/history` | None | `{revisions: {text, mentions, writtenAt, editedAt}[]}`, oldest first. The texts before each edit, kept for 90 days. Only the page owner and administrators can read them. An administrator needs a fresh step-up. Other accounts and signed-out readers get `404`. |
| `POST /api/comments/:id/answer` | `{action: "start"}`, `{action: "end"}`, `{action: "unmark", rangeId?}` or `{action: "offset", rangeId?, platform?, offsetSeconds, endOffsetSeconds?}` (0 to 172800) | `{answer: {replying, ranges} \| null}`. Only the page owner can start or end a reply, and change or remove its time ranges. Other accounts get `404`. A comment can have many time ranges. `ranges` lists them, oldest first. `answer` is null when the comment has no range. `start` adds a range, and the earlier ranges stay. While a reply is in progress, `start` gets `409`. `end` ends the reply in progress. Without one, `end` gets `409`. `replying` is true while a range has no end. A range has `id`, `startedAt`, `endedAt`, `source`, `stream` and `links`. `endedAt` is null while the owner replies. A range that the owner starts on the page has the `source` `manual`. A range of the topic card on stream has the `source` `auto`. See [Replies on stream](#replies-on-stream). `stream` is null when the page was not live at the start. It has `title` and `startedAt`. `links` has one link for each platform where the server knows that the stream was live. The order is YouTube, Twitch, Kick, then the other platforms. The server knows a live platform from the connected Twitch channel, from the live [stream session](stream-reports.md) and from the schedule. The address of a live YouTube stream comes from the broadcast whose chat the server reads, else from the schedule. A platform without a known address has no link. An automatic range in progress gets a link when the server learns of a live platform later. Its Twitch link to the channel becomes the Twitch VOD once Twitch has one. A link has `platform`, `url`, `offsetSeconds` and `endOffsetSeconds`. Each platform has its own start of the stream, so each link has its own time codes. `offsetSeconds` is the exact time code of the start, `endOffsetSeconds` that of the end, never before the start. `endOffsetSeconds` is null while the owner replies, and for marks from before the end time code existed. The `url` has the start time code for a YouTube video and a Twitch VOD. `offset` changes the newest range, or the range of `rangeId`. With `platform`, it changes only the link of that platform. Without `platform`, the first link gets the new time codes, and each other link moves by the same number of seconds. `offset` on a range without a link gets `409`, and so does `endOffsetSeconds` while replying. An end before the start gets `400`. A start moved past the end moves the end along. `unmark` removes each range of the comment, or only the range of `rangeId`. A `rangeId` that the comment does not have gets `404`. A comment shows its mark as `answer`. A comment without a range has no `answer`. A removed comment loses its ranges. |
| `GET /api/comments/:id` | None | `{comment, rootId, thread, handle, entryId}`. Exact comment and its thread, subject to page access. For a reply, `thread.replies` holds the 10 replies before and after it, and `thread.earlierReplies` counts the older ones it leaves out. |
| `GET /api/comments/:id/replies` | One of the `after`, `before` or `from` query parameters: a place `<createdAt>.<replyId>` | `{replies: Comment[], earlierReplies, laterReplies}`. Up to 50 replies of root comment `:id` after, before or from that place, oldest first. Without a parameter, the first 50. `earlierReplies` counts the replies before the first one and `laterReplies` the replies after the last one. Both are `null` for an empty page. The place stays valid after its reply goes. A reply or a hidden page gets `404`. Two parameters get `400`. |
| `POST /api/comments/:id/translation` | `{locale, text}`. `text` is the comment text that the reader sees. The answer is `409` when the comment changed. | `{translation: {text, mentions} \| null}`. Signed-in accounts only. `null`: the comment needs no translation, or the translation failed a check. `503` when translation is off. |
| `GET /api/entries/:id/mention-candidates` | `query`, at most 40 characters | `{users}`. At most 10 public profiles or participants in this community. Requires sign-in. |
| `GET /api/notifications` | Optional opaque `cursor`. Optional `filter`: `all` (default), `unread` or `mentions` | `NotificationSnapshot`: at most 50 notifications and groups, the unread count, the preferences, the next cursor, `pushKey` and `emailTo`. `unread` gives only the unread rows. `mentions` gives only the single `mention` notifications. The unread count is always the count of all rows. Another `filter` value gets `400`. `pushKey` is the public key for [browser push](#browser-push), or null when the server sends no push. `emailTo` is the address of the [email digest](#email-digest), or null when the server sends no email to the account. Requires sign-in. |
| `GET /api/notifications?group=<id>` | The ID of a group | `{items}`: at most 50 events of the group, newest first. Each item has `id`, `title`, `actor`, `href` and `createdAt`. `title` is null for a comment. A closed poll has no items. A group of another account gets `404`. |
| `POST /api/notifications` | `{action: "read", id, read}` | `{ok: true}`. Only the recipient can change read state. The ID can be a notification or a group. |
| `POST /api/notifications` | `{action: "readAll"}` | `{ok: true}`. Marks each notification and group of the account read. Each read group closes. |
| `POST /api/notifications` | `{action: "preferences", replies, mentions, topics, polls, comments, pollClosed, push, email, emailDaily}` | `{ok: true}`. Saves the in-app switches for new events. `push` and `email` have the same six switches for browser push and for the email digest. `emailDaily` is true for a daily digest and false for a weekly one. |
| `POST /api/notifications` | `{action: "subscribe", subscription: {endpoint, keys: {p256dh, auth}}}` | `{ok: true}`. Saves this browser for browser push. `400` for a push service that is not on the list, or a bad key. `503` when the server sends no push. |
| `POST /api/notifications` | `{action: "unsubscribe", endpoint}` | `{ok: true}`. Removes the browser from the account. A browser of another account stays. |

Comments include `editedAt` and `mentions`. Each mention contains `{userId, start, end}`.
Offsets use UTF-16 indices into the exact comment text. Do not trim the text before you send it.
Each new selection must match `@name` for an available account.
You can select up to five distinct accounts.

An edit can keep an existing mention after the recipient changes their name.
Plain `@name` text without a selection does not send a notification.

New replies and selected mentions send in-app notifications. The sender receives no notification.
If a reply also mentions its parent author, the recipient receives one notification.
The service uses their delivery preferences to select the notification type.

Edits do not send notifications. If you remove a mention, the service deletes its notification.
The inbox and exact-comment lookup omit deleted comments and inaccessible pages.
Notifications contain no comment excerpts. They link to the current comment.
The service does not send email notifications.

A reply or a mention has the `title` of its topic or poll.

#### Notification groups

These events go to a group, not to a single notification:

| Kind | Recipient | Event |
| --- | --- | --- |
| `topic` | The page owner | A new topic of another account on the page. |
| `poll` | The page owner | A new poll of another account on the page. |
| `comment` | The author of the topic or poll | A new comment of another account. A comment that sends the author a reply or a mention notification is not in the group. A later edit does not add it to the group. |
| `poll_closed` | The author of the poll | The time of the poll ends. |

A group collects the events of one kind and target. The target is the page for `topic` and `poll`, and the topic or poll for `comment` and `poll_closed`.
New events go to the open group of their kind and target. When you read a group, it closes, and the next event starts a new group.
If you mark a read group unread, it keeps its events and gets no new events.
If you set the preference of a kind to `false`, its open group closes.

The list counts the events of each group when it reads the group. A removed topic, poll or comment leaves the count.
A group without events leaves the list and the unread count.
The unread count counts unread single notifications and unread groups.

No API call ends a poll, so the inbox of its author adds the group at the next read.
The first read of an inbox only records the time. Polls that ended before that time get no group.

Each inbox keeps up to 200 notifications and up to 200 groups for up to 90 days. A group counts only its events of the last 90 days.
The next delivery and the hourly cleanup delete expired records.
Each sender can send up to 100 notifications per hour, with at most 10 per recipient.
Existing content quotas also apply.

#### Browser push

Browser push sends a copy of a new in-app notification to the browsers of the recipient.
Each kind has a push switch. All push switches are off until the account turns them on.
A push switch needs the in-app switch of its kind, because the push copies the in-app notification.

These events send a push:

- A reply or a mention notification.
- The first event of a group. Later events go to the open group and send no push.
- A closed poll.

After you read a group, the next event of its kind and target sends a push again.
The hourly job finds the closed polls and adds their groups.
If you read the inbox first, the group is there and the hourly job sends no push.

The page has a button that turns push on in this browser.
The browser asks for permission and subscribes at its push service.
The server keeps the endpoint and the keys of each browser, up to five browsers for each account, and removes the oldest.
A browser belongs to the account that turned push on in it last.
Sign-out turns push off in the browser.

The server sends only to the push services of Chrome, Firefox, Safari and Edge: `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `*.push.apple.com` and `*.notify.windows.com`.

The server encrypts each message for the browser (RFC 8291) and pads it to 4096 bytes.
It has a title, a short text, a link to the content on this site, and a tag.
The text is in the language of the recipient account.
The push service keeps a message for up to one day while the browser is offline.
When the push service answers `404` or `410`, the server removes the browser.
Other failures go to the log with the status and the host of the push service, never the endpoint.

Browser push needs the Worker secrets `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`: a P-256 key pair in unpadded base64url (RFC 8292).
The public key is the uncompressed point (87 characters). The private key is the `d` value (43 characters).
This command makes a pair:

```sh
node -e 'crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign"]).then(async (k)=>{console.log(Buffer.from(await crypto.subtle.exportKey("raw",k.publicKey)).toString("base64url"));console.log((await crypto.subtle.exportKey("jwk",k.privateKey)).d)})'
```

The first line is the public key, the second line the private key.
Store each one with `pnpm exec wrangler secret put <NAME> --name stream-bullets`.
A new key pair ends each subscription: each browser must turn push on again.
The test deployment refuses to start with either key, so it sends no push.

#### Email digest

The email digest is one email with the unread notifications since the last digest.
Each kind has an email switch. All email switches are off until the account turns them on.
An email switch needs the in-app switch of its kind.
The digest is weekly. The account can change it to daily.

No new unread notifications: no email.

The first digest comes one period after the account selects the first kind.
A digest lists up to 10 notifications and groups. A group counts only its events since the last digest.

It has only what the inbox of the account shows, in the language of the account.
The hourly job sends the digests, up to 150 in 24 hours. The other accounts wait for a later run.
Cloudflare limits the emails of a day, and the rest stays free for the notices of administrators.

The pictures of the email have the same address for each account. They do not show who opened the email.

The email goes only to a verified address of the account.
The sender is `notifications@streambullets.com`. Replies go to `support@streambullets.com`.
Each email has a link to the settings and a link that stops all notification emails without a sign-in.

The stop link opens `/unsubscribe/<token>`. Its button sends a `POST` to the same address.
The one-click unsubscribe of a mail provider sends that `POST` too (RFC 8058).

When Cloudflare blocks an address after a bounce or a spam report, the server turns the email switches of the account off.
Other failures go to the log with the error code, never the address.
The digest needs `NOTIFY_EMAIL` and `NOTIFY_FROM`. The test deployment refuses to start with either one, so it sends no email.

### Replies on stream

The topic card on stream starts and ends time ranges automatically. These ranges have the `source` `auto`.
A range is in progress only while the stream is live and the topic layer is on stream in an output.

- The topic on the card has a range of its own. That range has no comment.
- A comment on the card has a second range, of that comment. The range of the topic continues.
- A different comment on the card ends the range of the earlier comment and starts a range of the new comment.
- With a comment on the card, `replying: false` ends only the range of that comment.
  Without a comment on the card, it ends the range of the topic.
- A different topic, a topic layer that is not on stream, and the end of the stream end each range in progress.

The server compares the ranges with the overlay after each change of the overlay.
It also compares them at the start and at the end of a [stream session](stream-reports.md).

A stream that is only on the schedule has no stream session, so no session starts its ranges.
For such a stream, Live in Streamer tools sends `POST /api/overlay/ranges` at the scheduled start.
Live sends it only while the topic card is on stream and has no range in progress.
It also sends it when Live opens with such a card. Each one counts in the write quota of the owner.

The hourly cron job `answer_ranges` ends the ranges of a stream that no session ended.
Such a range takes the end of its session, or the scheduled end of its stream.
An automatic range has the same `stream` and `links` as a manual range.
A stream without a known live platform gives a range without links.

The owner can use the comment answer endpoint during an automatic range:

- `start` adds a manual range. The comment then has two ranges in progress.
- `end` ends each range in progress of the comment.
- `end` and `unmark` of the comment on the card also set `replying` to `false`. Thus the card starts no new range.

A removed comment loses its ranges, and the card then shows its topic. The range of the topic continues.
A deleted topic loses its ranges and the ranges of its comments.

The page loader, `GET /api/streamers/:handle` and `GET /api/entries/:id` give a topic an `onStream` field: `{live, ranges, answered, total}`.
A topic has no `onStream` when the topic and its comments have no time range.

- `live` is true while a range of the topic is in progress.
- `ranges` lists the ranges of the topic, oldest first.
- `total` counts the top-level comments of the topic. It does not count a removed comment.
- `answered` counts those comments that have a time range.

The overlay data has the comments of the topic card:

- `data.topicComment` is the comment on the card, or `null`. The overlay page and the dock also get it.
  With `commentText: "translated"`, it has the stored translation to `commentLocale` as `translation`.
  Without a stored translation, the card shows the original text.
- `data.topicComments` is `{items, total, reply}`. Only the owner and the dock get it.
  `items` holds a maximum of 50 top-level comments of the topic, oldest first. `total` counts all these comments.
  `reply` is the newest automatic range of what the card shows, or `null`.
  For the owner, each item has its translation to the language of the owner. The dock gets no translations.
- Each topic of `data.topics` that has a time range has the same `onStream` field. Only the owner and the dock get it.
  Live shows it as a badge in the list of the topics.

When `POST /api/comments/:id/translation` stores the translation that the card shows, the overlay loads the comment again.

## Comment translation

A reader sees each comment in the language of the site for that reader.
Workers AI translates a comment to one of the site locales.

The comment lists and the lookup of one comment give each comment with a `translation` field:

- `{text, mentions}`: the stored translation for the language of the reader.
- `null`: the comment needs no translation, or its translation failed a check.
- No field: the server has no result. The page of a signed-in reader then asks for the translation with `POST /api/comments/:id/translation`.

A signed-out reader gets the stored translations and starts no new one.
The page shows a control on each translated comment. The control shows the original text of that comment.

The server stores each result, so the model runs one time for each comment text and locale.
An edit or a removal of the comment deletes its stored translations.
Text without letters starts no model.

Text in the language of the reader has no translation and starts no model. The reader sees the original text.
The server finds this language without the model.
The letters tell Russian, Ukrainian, Hindi, Japanese and Chinese text.
For text in Latin letters, the library `eld` gives the language. When it is not sure, the language stays unknown.

The server shows a translation only if it has the same Markdown blocks, marks, code, links and mentions as the comment.
Lines in one paragraph can be different: the model joins lines that the author divided.
The model can also divide a long paragraph into more paragraphs. Two paragraphs of the comment must stay two.

The translation must also be in the language of the reader. The model sometimes answers in a different language.
A line with only a link at the start or at the end of a comment does not go to the model. It stays as it is.

These rules also apply to topics, polls and ideas.

Each account has a limit of new translations in one minute, and 500 model starts in a UTC day (`ACCOUNT_DAILY_STARTS`).
All accounts together have a daily limit of model starts. An edit or a removal of a comment does not decrease the count, and a failed start stays in it.
Two readers who ask at the same time start the model one time: the second reader gets `409` and can try again.
A deployment without the `AI` binding has no translation.

## Translation of new content

A person posts a topic, a poll or a comment, or edits a comment.
The server then translates that item to English after the response, and stores the result.
The start counts against the daily limit of the author (`ACCOUNT_DAILY_STARTS`), so repeated edits cannot use the starts of all accounts.
After that limit, the item waits for the job below.
A signed-in reader of a different language gets the translation at the time of the read, and the server stores it for the next readers.

A job runs each 10 minutes. It translates to English the content that has no English result: content from before this rule, and an item whose translation failed.
It takes the newest items first, 4 comments and 4 entries in one run. The same run translates the text of pages to English: one text of each of 2 pages.

At the end of the UTC day, the job also translates to the other site languages.
From 20:00 UTC (`FILL_FROM_HOUR`), each run spends the starts that the day did not use, up to 700 starts in the day (`DAILY_FILL_STARTS`).
This number is about the free daily Workers AI allowance, which starts again at 00:00 UTC.
The starts of readers and of English translations count first. One run spends at most 100 starts (`FILL_RUN_STARTS`).
The language that most accounts chose comes first, and the newest items of each language come first.

The daily limit of model starts applies to all these paths.

## Topic and poll translation

A reader also sees each topic, poll and idea in the language of the site for that reader.
The translation has the title, the description and the answer options.
The model gets these three parts as JSON and answers with JSON of the same form.

The page loader, `GET /api/streamers/:handle` and `GET /api/entries/:id` give each entry with a `translation` field. The field has the same three states as the field of a comment, and its value is `{title, body, options}`.

`POST /api/entries/:id/translation` with `{locale, title, body, options}` gives `{translation}`. Send the text that the reader sees in the text fields. A different text gets the answer `409`.

The server shows a translation only if it passes these checks:

- The title has one line.
- The answer options have the same number and different names.
- The description has the same line breaks and links.

The limits, the daily count and the stored results are the same as for comments.

## Page text translation

A reader also sees the About text, the Community cards and the scheduled streams in the language of the site.

The page loader gives these fields:

- The page has `aboutTranslation`, a text.
- Each card has `translation` with `{title, body, buttonLabel}`.
- Each stream has `translation` with `{title, notes}`.

`GET /api/streamers/:handle/events` gives the same field with each stream.
`GET /api/streamers` and the directory give `aboutTranslation` with each page.
Each field has the same three states as the field of a comment.

The owner saves the page profile, the cards or a stream. The server then starts the English translations after the response.
The other site languages come from the end-of-day run of the job (see "Translation of new content").
The server stores one result for each text and site language. Streams with the same title and notes use one result.
After a change of a text, the server deletes the results of the old text.

The page does not ask for these translations. A reader gets only the stored results.
The on-stream overlay and the calendar feed show the original text.

## Markdown in comments

The service stores the exact text that the author sends.
The page formats the text when it shows a comment or a reply.

The comment field is an editor that shows each format while the author types.
The toolbar of the editor has one button for each format in the table below.
When the author types Markdown syntax, the editor shows its format immediately.
`Ctrl+B` sets bold text, `Ctrl+I` sets italic text, and `Ctrl+K` opens the link field.
The editor sends the comment as Markdown text, so the stored text has the same syntax as before.

At first, the page shows a text field without formats.
This field works without the editor code.
The editor code loads after the page and then replaces the field.
The text and the mentions in the field move to the editor.

Comments support this Markdown syntax:

| Syntax | Result |
| --- | --- |
| `**text**` | Bold |
| `*text*` | Italic |
| `~~text~~` | Strikethrough |
| `` `text` `` | Inline code |
| `[label](https://example.com)` or a plain web address | Link |
| `- item` | Bullet list |
| `1. item` | Numbered list |
| `> text` | Quote |
| Three backticks on the lines before and after the text | Code block |

One line break in the text starts a new line. An empty line starts a new paragraph.
Selected mentions keep their highlight. A mention inside code shows as plain code text.

The page shows all other syntax as the typed text.
This rule applies to HTML, images, headings, tables, footnotes, task lists, rules, and reference links.

Safety rules:

- `parseCommentMarkdown()` uses the `marked` lexer and returns a typed tree.
- The page creates React elements from that tree. It never inserts HTML from a comment.
- A link must use `http:`, `https:`, or `mailto:`. The page shows other link syntax as text.
- Each link opens in a new tab with `rel="nofollow ugc noopener noreferrer"`.
- Quotes and lists can nest eight levels. The page shows deeper levels as text.
- Only code blocks scroll sideways. Other text wraps.
