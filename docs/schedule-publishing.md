# Schedule publishing

The owner can publish a single scheduled stream to the connected Twitch and YouTube channels.
One save of the schedule form sends the stream to each selected platform.
Kick is not in the list. Its public API has no schedule calls.

## Settings and scopes

Publishing is off by default. The owner turns it on for each platform in **Channels**.
A platform with publishing on asks for one more scope at the next connect or reconnect:

| Platform | Scope |
| --- | --- |
| Twitch | `channel:manage:schedule` |
| YouTube | `https://www.googleapis.com/auth/youtube.force-ssl` |

On YouTube, chat posting uses the same scope.
The state of each platform is `off`, `ready`, or `reconnect`.
The state is `reconnect` when publishing is on and the connection does not have the scope.
A save to a platform with publishing off gets `409 publish_off`.

The API is `GET` and `PATCH /api/schedule/publishing`.
The settings are `twitch`, `youtube`, and `youtubeGameText`.

## Calls

The `ChannelIngest` object of the page holds the tokens, so it makes each call.
The Worker sends it one message for each platform.

| Action | Twitch | YouTube |
| --- | --- | --- |
| Create | `POST helix/schedule/segment`, not recurring | `liveBroadcasts.insert`, public |
| Edit | `PATCH helix/schedule/segment` | `liveBroadcasts.update` |
| Cancel | `PATCH` with `is_canceled: true` | `liveBroadcasts.delete` |
| Delete | `DELETE helix/schedule/segment` | `liveBroadcasts.delete` |

Twitch takes a duration from 30 to 1380 minutes. The server clamps the duration of the stream to this range.
Twitch keeps a segment after a cancel and marks it on the schedule. YouTube has no such mark, so a cancel deletes the broadcast.

The owner can publish only a single stream. A series or a repeat on a published stream gets `publish_series`.
A stream that started stays on the platforms as it is.

A delete removes the stream from the platforms first.
The answer lists in `left` each platform that did not remove its copy. The owner removes that copy by hand.

## Games

The schedule form has one game list for all platforms. It is the Twitch category list.
`GET /api/schedule/games?q=` reads it with the app token of Twitch, at most 30 times a minute for each account.
The interface waits for a pause in typing before it searches.

On Twitch, the game is the `category_id` of the segment.
YouTube has no API field for the game title.
With a game, the server sets the video category to Gaming (`20`) with `videos.update`.
When `youtubeGameText` is on, the game name also goes into the description and the tags. This setting is on by default.

The `videos.update` call clears each snippet field that it does not get.
So the server first reads the video with `videos.list` and sends back the tags and the audio language of the owner.
The publication keeps the tag that the server added and the category before Gaming.
When the game changes or goes, the server removes only its own tag and restores that category.

The broadcast stays when its game call fails. The publication then has the failure and keeps the broadcast.
The retry updates that broadcast and does not create a second one.

The owner can set the game title in YouTube Studio. Each YouTube publication has a `studioUrl` for this.
The server does not use the private API of YouTube Studio.
That API needs the session cookies of the owner, and the YouTube API terms do not allow it.

## Quota

Each YouTube call spends the daily quota of the page.
A broadcast call costs 1 unit. A game costs 51 more units: 1 for `videos.list` and 50 for `videos.update`.
A save without a game spends these units only when it removes a game that the server set.
When the page has no quota left, the publication gets the failure `quota`.

## States and retries

Each published stream has one row in `stream_event_publications` for each platform.
The state is `published`, `cancelled`, or `failed`. A failed row has one of these failures:

| Failure | Meaning |
| --- | --- |
| `reconnect` | No connection, or the connection does not have the scope. |
| `refused` | The platform refused the call. Twitch does this for a channel that is not an affiliate or a partner. |
| `rejected` | The platform refused a value, for example a start that overlaps another Twitch segment. |
| `quota` | The page has no YouTube quota left for the day. |
| `gone` | The platform no longer has the stream. The next save or retry creates it again. |
| `failed` | The platform did not answer. |
| `unavailable` | Channels are off on the server. |

Each save sends the stream to each platform that has it.
`POST /api/events/:id/publish {platforms}` retries a failure or adds a platform after the save.
`GET /api/schedule/publications` gives the states of the upcoming published streams.

Overlapping saves or retries make one call at a time on each platform.
The first sync claims the platform, and the others skip it.
The claim ends when the sync stores its answer. It expires after two minutes, so a lost answer does not block the retry.
After it stores the answer, the sync reads the stream again and sends the edits that came in meanwhile.
Each call starts from the stored game tag and category, and a cancel or a delete ends a stream that a create just made.

The public schedule, the calendar feed, and the search data link the published stream on the primary platform.
The owner can enter a channel page, but viewers then get the scheduled stream itself.
The form keeps the address that the owner entered.

## Import

A published stream is also a source in `stream_event_sources`.
The schedule import then finds the stream on the platform and links it to the same entry. It adds no second entry.

The app does not publish a stream again to a platform where the import found it: the save gets `409 publish_imported`.
The app does not take over that copy either. On Twitch, its id can name a recurring segment. An edit of its title, category, or duration changes each date.

## Test deployment

The test deployment calls no platform.
Each call succeeds with a made-up stream. The game list has three test games.
