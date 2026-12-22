# Streamer tools

**Streamer tools** is the page of the owner at `/tools`. The header of a streamer page has its **Tools** tab.
Only the owner of the page can open it.

| Section | Address | Use |
| --- | --- | --- |
| **Live Studio** | `/tools` or `/tools?view=live` | Build the overlay, add it to OBS, and run the stream. See [overlay composition](overlay-composition.md). |
| **Channels** | `/tools?view=channels` | Connect the channels. Each connected channel reads its support events: the section has no switch for them. See [channel connections](channel-connections.md). The **Tips** part connects Ko-fi or Buy Me a Coffee. See [tip services](tip-services.md#owner-setup). |

The page opens the **Live Studio** section. This document also calls it the studio screen.
The section **Reports** is at `/tools?view=reports`. See [Stream reports](stream-reports.md#reports-section).

Before, the page had a **Live** section and an **Overlay** section. The studio screen has the parts of the two sections.
The old addresses `/tools?view=overlay` and `/overlay-control` open the studio screen.

| Area | File |
| --- | --- |
| Route and loader | `app/routes/tools.tsx` |
| Sections and their addresses | `app/lib/shell.ts` (`toolsViews`, `toolsPath`) |
| Title and section tabs | `app/components/tools/tools-head.tsx` |
| Studio screen | `app/components/tools/live-section.tsx` and the `live-*.tsx` files beside it |
| Studio **On stream** | `app/components/overlay/composition-editor.tsx`. See [the editor](overlay-composition.md#editor). |
| Chat log | `app/lib/live-chat.ts` |
| Support events in the chat log | `app/components/tools/live-support.tsx` |
| Overlay state and saves | `app/components/overlay/use-overlay-state.ts` |

## Title and section tabs

The approved design is in `design/components/StreamerTools/README.md`.

On a desktop, the title is the name of the page. The sections are text tabs below the title.

On a phone, the layout is different. A phone is a screen with a maximum width of 700 pixels.

- The sections are tabs of equal width in one line below the site header. The line has the full width of the screen.
- A tab shows only an icon: `live`, `channels`, or `reports`. The name of the section is the tooltip of the tab and its name for a screen reader.
- A tab is a minimum of 48 pixels high. The open tab has the gold fill.
- The line of tabs stays below the header while the page scrolls.
  On a screen with a maximum height of 544 pixels, the line scrolls with the page.
- The title is the name of the open section. The name of the page does not show.

The title, the tabs, and each section are in one column. The column is at most 1300 pixels wide, and all parts have the same left and right edges.

The page has one `h1` title at each width. The title of the browser tab is the name of the page in each section.

The header of a streamer page can show a live pill. On a phone, the pill is below the name of the streamer.
The left edge of the pill is at the left edge of the name. The header does not become higher.
This applies to each page with that header.

If the header is too narrow for the pill below the name, the pill is on the lower edge of the avatar.
That occurs on a screen that is less than 360 pixels wide, and at a larger text size on a wider phone.

## Live Studio

The studio screen has the overlay and the controls for a stream on one page. From top to bottom, it has these parts:

1. **Channels and OBS**: one line with the state of each channel and of OBS, and **OBS setup**.
2. **On stream**: the studio. It has a toolbar, the row of layers, the picture, and the details panel.
3. **Chat** and **Activity**, side by side.

Each part is a panel.

Each control saves with `POST /api/overlay`, or with the API of the poll for **Close voting**.
The live room sends each change to OBS and to the other tabs of the owner at once. OBS does not load the page again.
After a reconnect, the screen shows the state of the server.

The screen reads the activity feed of the owner through one connection.
The picture, the chat, the activity list, the count of the goal, and the characters use that connection.

### Channels and OBS

The part is one line. It shows the name of each channel and of OBS with a state icon, as the cards of the
**Channels** section do. The words are in the tooltip of the icon and in the text for screen readers:

| Icon | Channel | OBS |
| --- | --- | --- |
| `success` | Connected. | At least one OBS source uses the overlay link. |
| `rejected` | Needs attention. The words also give the problem. | Not used. |
| `minus` | Not connected. | No source, with the time when the last source went away. |

The link to the **Channels** section and the button **OBS setup** are at the end of the line.

### OBS setup

**OBS setup** opens a panel below the line. The panel stays closed when the page opens. Its title is **Add to OBS**.
The button tells a screen reader if the panel is open (`aria-expanded`).

The panel has three numbered links, one below the other:

1. **Horizontal output**: the link for a browser source of 1920 × 1080 pixels.
2. **Vertical output**: the link for a browser source of 1080 × 1920 pixels.
3. **Control your stream from inside OBS**: the dock link, in a closed section. See [Dock link](#dock-link).

The title row has the buttons **Show links** and **Regenerate links**. A page without a link has **Create links** there.
Each output shows the size of its browser source and its state in OBS.
While the links show, each output also shows its link and a button that copies it.
The panel does not show a link for each layer. See [URLs](overlay-composition.md#urls).

Below the links are two closed sections: the guide for a first use of OBS, and the Twitch switches.
See [OBS setup](obs-setup.md) and [Twitch chat only](overlay-composition.md#twitch-chat-only).

### On stream

**On stream** shows what OBS shows, and the owner changes it there. See [the editor](overlay-composition.md#editor) for each part.

- The toolbar has the **Horizontal** and **Vertical** tabs, the list **Layout**, and the icon buttons at the end of the line.
  It also has the background of the picture and the note **Changes go live right away**.
- The row of layers has one chip for each layer. A chip of a layer on the grid shows a dot.
  Some chips also show a short state, such as the number of votes of the poll.
- The picture is the grid of the selected output on the composition, with the real content and the real chat.
  If that output shows Twitch chat only, the picture does the same.
- The details panel is beside the picture and has the same height. It scrolls inside that height.
  On a screen that is less than 1100 pixels wide, the panel is below the picture.

The page keeps the recent chat of its connection, without the messages that a moderator removed.
When the chat layer goes on stream while the screen is open, the picture shows that recent chat at once, as OBS does.

#### Details panel

Select a layer on the picture or with its chip. The details panel then shows that layer.
Without a selected layer, the panel shows the text **No layer selected**.

The head of the panel has the name of the layer and an eye icon button. The name of the button is **Show on stream**.
The button shows as pressed while the layer is on stream. Its tooltip is **On stream** or **Hidden on stream**.

Each layer has the eye. The eye shows or hides the layer in OBS. The layer stays on the grid.

The body has the live controls of the layer first, and then its settings.
For the poll, the topic, and the Community card, the list that selects the item is before the live controls:

| Layer | Live controls |
| --- | --- |
| Poll | See [Poll](#poll). |
| Topic | See [Topics from your viewers](#topics-from-your-viewers). |
| Message banner | See [Message banner](#message-banner). |
| Alerts | **Test alert** with **Send test**, **Mute alerts**, and the alert on stream with **Skip**. See [Alert controls](#alert-controls). |

The other layers have settings only. See [Settings of the selected layer](overlay-composition.md#settings-of-the-selected-layer).

The panel of the Goal layer shows the title, what the goal counts, the target, and the count with **Start again**.
A layer has its live controls only while it has a place on the grid of the selected output.
To add a layer to the grid, select its chip.
To remove the selected layer from the grid, select the small X button at the top-right corner of the layer on the picture.
See [Add and remove a layer](overlay-composition.md#add-and-remove-a-layer).

#### Lock the layout

**Lock the layout** is an icon button in the toolbar, and a toggle. Use it during a stream, so that a wrong press does not move a layer.
While the lock is on, these rules apply:

- The picture does not move a layer, change its size, or remove it. The keys for these actions do nothing.
  A message tells the owner that the lock is on.
- A chip does not add its layer. The chip of a layer that is off the grid is not available.
- The picture shows no grid lines, no handles, and no X button to remove a layer.
- The owner can select a layer, and each control of the details panel works.

The browser keeps the lock in its local storage (`sb.studio.locked`). The layout is open for changes by default.

### Poll

These controls are in the details panel of the poll layer. They are for the poll of the poll layer.
The poll layer shows the latest active poll, or the poll that the owner selected in the list **Poll** of the panel.

The part shows the title of the poll, its status, and the number of votes. Below them, one row has these controls:

| Control | Result |
| --- | --- |
| **Copy link** | An icon button. It copies the address of the poll on the page. |
| **Show results on stream** | An icon button and a toggle. Pressed, the results show on stream. Voting continues. |
| **Close voting** | Ends the vote on the page. The page then shows the results. You cannot open the vote again. |

**Close voting** asks first. It opens the dialog **Close voting?**. Select **Close voting** in the dialog to end the vote.
**Close voting** shows only while viewers can vote. A Mash Battle has its own controls and no **Close voting**.

To hide the poll layer, use the eye in the head of the panel. Voting stays open on the page.
To show or hide the QR code, use **Show QR code** in the settings of the layer.
See [Settings of the selected layer](overlay-composition.md#settings-of-the-selected-layer).

The OBS dock has its own poll part. The names of some controls are in code format here: the writing check of this repository reads them as text.
The dock has **Copy link**, **Show QR code** or **Hide QR code**, `Reveal results` or **Hide results**, **Close voting**, and `Take off air` or `Put on air`.
In the dock, **Close voting** does not ask first.
The three controls that change the stream fill one row in equal columns: two columns when **Close voting** does not show.
The row adapts to the width of the part:

| Width of the part | Layout |
| --- | --- |
| 30 rem or more | One row. The icon is before the label. |
| From 21.5 rem to 30 rem, as on a phone | One row. The icon is above the label. |
| Less than 21.5 rem, as in a narrow dock | One column of buttons with the same width. |

The widths are in rem. Thus a larger text size gets the narrow layout on a wider screen.
A label that is too long for its button continues on a second line. The button does not cut the label.

A poll layer that shows the latest active poll changes its poll when that poll closes.
It then shows the next open poll of the owner. If no poll is open, it shows the newest poll of the owner.

### Topics from your viewers

These controls are in the details panel of the topic layer.
Select the topic in the list **Topic** of the panel. The list has the topics of the page.
The eye in the head of the panel shows the topic layer on stream or hides it.
When you hide the layer, the time range of the topic or the comment on the card ends.

The OBS dock has a list of topics in place of the list **Topic**.
The dock lists the six newest topics. If the topic layer shows an older topic, that topic is the first in the list.
Each row shows the author and the number of likes of the topic.
The link to the topic board is above the list.

The list **Topic** and the list of the dock leave out each topic whose comments all have an answer.
A topic without comments stays in the list. The topic that the topic layer shows also stays.
Select **Show answered topics and comments** below the list to show these topics again.
The browser keeps the setting. The setting is off at the start.

A topic that was on a live stream has a badge below its author.
The badge shows **On stream now**, or **Discussed** with the date of the last time on stream.
It also shows the number of comments with an answer, for example **3 answered**.

A title shows in the language of the owner, from the stored translation of the topic, as on the topic board.
A topic in a language that the owner reads, or without a stored translation, shows the title of its author.
The topic layer on stream and the picture show the title of the author.
In the dock, `Feature on stream` shows a topic in the topic layer and turns the layer on.
`Take off air` turns the topic layer off. The topic stays on the page.

When the Alerts layer is on stream, the author of a featured topic gets a credit: an alert of the **Featured topic** rule.
The owner features a topic when the topic comes on stream in the topic layer.
The credit also shows in **Activity** and in the chat list, with the name of the author and "topic on stream".
The author gets one credit for each feature. A topic that stays on stream gives no second credit.
See [Topic credit](channel-connections.md#topic-credit).

In the dock, a line divides the rows of the list. The button of a topic is at the end of its row.
The buttons of the topics and the buttons of the message banner have one width and the same right edge.
In a part that is less than 30 rem wide, each of these buttons has the full width of the part.

#### Topic card on stream

Below the list **Topic**, the panel shows what the topic layer shows: the topic, or one comment of it.
One line names what the card shows: **Topic**, or the comment, such as **Comment 3 of 12**. The line also has these controls:

- **Show the translation on stream**: an icon button and a toggle. Pressed, the comment on stream shows its translation.
  The translation is in the language that the owner reads at that moment.
  The button shows only for a comment with a stored translation. Without it, the comment on stream shows its original text.
- **Stop replying** or **Start replying**. See the time ranges below. The button does not show while no stream is live.

Below the line, a box shows the text of the card between two arrow buttons:

- **Next comment** and **Previous comment** show the comments of the topic one at a time, the oldest first.
  **Previous comment** on the first comment shows the topic again.
  The card has the first 50 top-level comments of the topic. It does not show replies and removed comments.
  Past 50 comments, the comments without an answer come first.
- The arrows skip the comments that have an answer, unless **Show answered topics and comments** is on.
  The number in **Comment 3 of 12** still counts every comment.
  For a topic whose comments all have an answer, the card shows a note that each comment has an answer.
- The box has a fixed height. A long text scrolls in the box.
- The box shows the text of the comment that the overlay shows: the original text or the translation.
- On the overlay, the new card moves in from the side of the step.
  It comes from the right for the next comment, and from the left for the previous comment or the topic.
  With reduced motion on the computer that runs OBS, the new card shows without movement.

The card of the OBS dock also has **Back to the topic**, and **Comment text on stream** with **Original** and **Translated**.

The card records the time of each reply on a live stream. The owner does not start it.

- The topic has its own time ranges. Each comment has its own time ranges.
- A range starts when the card shows the topic or the comment on a live stream.
- A range ends at the next comment, at a different topic, when the layer goes off stream, and at the end of the stream.
- **Stop replying** ends the range, and the card stays on stream.
  With a comment on the card, it ends only the range of that comment. The range of the topic continues.
- **Start replying** starts a new range. The earlier ranges stay.
- While no stream is live, the card records no time.
- A stream that is only on the schedule has no connected channel that tells its start.
  Keep **Live** open with the card on stream: at the scheduled start, the page asks the server to start the range.
  The page also asks when **Live** opens during such a stream.

On the public page, a topic with such a range shows a card: **On stream now** or **Discussed on stream**.
The card has the stream, its date, and each time range with its length, for example **1:24:19–1:25:27 (1 min 8 s)**.
It has a button for each platform: YouTube, Twitch, Kick, then the other platforms.
A comment with an answer shows the same card: **Answered on stream** or **Replying now**.
A line under the topic card shows how many comments have an answer, for example **3 of 12 comments answered**.

The page owner has a **⋯** menu on each range of a comment that ended:

- **Edit time range** opens the times in place of the card. Type them as hours, minutes and seconds, as the video
  player shows them. The **−5 s** and **+5 s** buttons move a time by five seconds. The links of every platform move
  together. The end must not be earlier than the start.
- **Start replying again** starts a new range. The earlier ranges stay.
- **Remove this time range** removes one range. It shows when the comment has more than one range.
- **Remove the answered mark** removes every range of the comment.
See [Replies on stream](api.md#replies-on-stream).

### Message banner

These controls are in the details panel of the message banner layer.
The part has the field **Message**, the style, and **Hide after**. The text has a maximum of 120 characters.

OBS follows the text while you type. The page saves the text 300 milliseconds after the last key.
A change of the style or of **Hide after** saves at once.
To hide the banner, use the eye in the head of the panel, or clear the text.
The text is a draft while the layer is off: viewers do not get it.

The style has two buttons, **Calm** and **Loud**. Each button shows a small sample of the banner.
The API stores the two styles as `info` and `hype`.

The OBS dock has its own message part. It has `Put on stream`, **Update on stream**, and `Take off air`.

A banner without a text shows nothing in OBS: no card and no background.
In the picture of the studio, a dashed box with **Message banner: nothing on stream** marks its place. OBS does not get this box.

**Hide after** sets how long the banner stays on stream. It is one setting with these values:

- **Stay until I hide it**. This is the default.
- 15 seconds, 30 seconds, 1 minute, or 5 minutes.
- In the OBS dock only, **Custom time**: a whole number of seconds, minutes, or hours, from 5 seconds to 24 hours.
  A value outside these limits shows an error below the field, and the button stays off. The page does not change the value.
  In the studio, a time from the dock shows as its own value in the list.

The server keeps the end of the banner in server time. Thus an OBS page that opens after the end does not show the banner.

- The time starts when the banner comes on stream.
- Each save of the text, the style, or the time starts the time again.
- While the banner is on stream, the panel shows the remaining time, such as **Hides in 0:25**.
- After the end, the panel shows **The time ended: the banner is off stream**. The text stays in the field.
  A new text or a different time shows the banner again.

### Chat

The part shows the merged chat of the connected channels. It keeps the newest 500 rows.
The list follows the newest row.

The list also shows the support events of each connected channel that reads them.
See [Support events](#support-events).

- A scroll up pauses the list. **Pause chat** also pauses it.
- A paused list keeps its place and shows the number of new messages.
  It keeps each message that it shows, and at most 500 new messages.
- **Jump to latest** shows the new messages and follows the newest message again.
- A toggle for each platform shows or hides the messages of that platform. Each toggle has the icon of its platform.
  A toggle that shows its platform has a solid gold border. A toggle that hides it has a dashed border and muted text.

The pause and the platform buttons apply to this browser only. They do not change what OBS shows.

**Hide commands** in the settings of the chat layer also applies to this list. The option is on by default.
With the option on, the list has no row for a command, and a paused list does not count it.
The list keeps these messages: when you clear the option, they show again in their places.
See [Commands](overlay-composition.md#commands).

A message that a moderator deleted stays in its place without its text.
The same applies to each message of a viewer who got a ban or a timeout.
This also applies during a pause of the list.
After a reconnect, the server tells from which time its chat history is complete.
The part then shows each newer message that the server no longer has as removed.

The chat uses the activity feed of the owner. See [channel connections](channel-connections.md).
The owner can use the list with a keyboard: the list takes the focus, and the arrow keys scroll it.

### Support events

A support event is a row in the chat list, at the time of its arrival. The row has these parts:

- The icon of the platform.
- The name of the supporter, or "Anonymous" when the event names no supporter.
- A line that tells the kind and the amount, for example "100 Bits" or "subscribed for 3 months".
- The text of the supporter, if the event has one. The row shows it as text only.

The line shows money in its currency and in the format of the language. The page converts no amount.
A support row has a gold edge and a tint, so it does not look like a chat message.

These rules apply to support rows:

- The list has one row for each event. A replay and the copy in a reconnect snapshot add no second row.
- No moderation event removes a support row.
- The limit of 500 rows applies to chat and support rows together.
- The platform buttons also show or hide the support rows of the platform.
- A paused list counts new support rows with the new messages.

The full-screen chat and the dock show the same rows.
After a load of the page, the list has the support events that the server keeps: the newest 50, for 10 minutes.

### Full-screen chat

**Open chat full screen** shows the chat on the full screen. It is for a phone that stands in front of the streamer.
The view is in the address: `/tools?view=live&chat=full`. Thus the Back button of the browser also closes it.

The view has these controls:

- **Exit** closes the view. The studio screen is then at the same place as before. The Escape key does the same.
- **Smaller text** and **Larger text** change the text size in five steps. The device keeps the size.
- The platform buttons and the pause work as in the chat part.
  A paused list keeps the message that the streamer reads when the view opens and when it closes.

One line gives the item on stream: the poll, or the topic, or the message banner.
With the phone upright, the controls are above the chat.
With the phone on its side, the controls are in a rail at the side, and the chat has the full height.

The view asks the browser for a screen wake lock, so the screen stays on while the view is open.
The browser takes the lock away when the page goes out of view. The view gets the lock again when the page shows again.
**Exit** releases the lock.
In a browser without the wake lock, or when the browser refuses the lock, the view shows a note.
The note tells the streamer to stop the screen lock of the device.

If the browser can show an element on the full screen, the view asks for that. Then the browser bars go away too.
If the streamer leaves the full screen of the browser, the view closes.
Safari on iPhone cannot show an element on the full screen. There, the view covers the page and its bars.

The page has a web app manifest, `public/tools.webmanifest`, with `display: standalone`.
A streamer can add **Streamer tools** to the home screen of a phone.
It then opens the full-screen chat without browser bars.

A new message fades in. The Motion setting of the site and of the system stop this motion.

The full-screen chat shows support events as the chat part does. See [Support events](#support-events).
The full-screen chat has no activity. To control the alerts, use the details panel of the alerts layer.

### Activity

The **Activity** part lists the recent support events.
On a wide screen, it is beside **Chat** and has the same height. Its list scrolls inside that height.
On a narrow screen, it is after **Chat**.
It uses the activity feed of the screen and opens no second connection.

The list has the recent support events, newest first. It keeps the newest 100.
Each row has these parts:

- The icon of the kind.
- The title: the name of the supporter and what the event is, for example "LanternFox gave 5 subscriptions".
- **Replay**, beside the title.
- The details line below the title and the button: the platform and the age of the event.
  For a tip, the line gives "Your tip page". For a topic credit, it gives StreamBullets.

**Replay** shows the alert of an event again. It shows only while the server can replay the event.
The server keeps the newest 50 support events for 10 minutes. Thus an older row has no **Replay**.
If the server does not have the event any more, the button goes away from the row.
A row for an event that the server sent again as a replay has no **Replay**.

A test and a replay show an alert again. They do not count for a goal, a report, or revenue.
The last line of the part tells this.

**Replay** needs the Alerts layer on stream in an output. Without it, the part tells this, and the buttons are off.
While the mute is on, a line in the part tells that the mute is on.

### Alert controls

The controls of the alerts are in the details panel of the alerts layer, before the rules of the layer:

| Control | Result |
| --- | --- |
| **Test alert** and **Send test** | **Send test** is an icon button. It shows the selected sample alert on stream. |
| **Mute alerts** | An icon button and a toggle. Pressed, no alert shows on stream. |
| **Skip** | Ends the alert on stream. The next alert that waits then starts. |

**Mute alerts** stops the alert on stream at once and removes the alerts that wait.
An event that comes during the mute does not show later. It still counts for the goal.
While the mute is on, the button shows as pressed.

While an alert is on stream, a box with a gold border shows it, for example "On stream now: LanternFox gave 5 subscriptions".
The box has these items:

- **Skip**.
- One line gives the time until the alert ends, in seconds. When alerts wait, the line also gives their number, for example "4 s left · 2 alerts wait".
- For a test or a replay, the line starts with "Test" or "Replay".

The seconds go down with the clock of the page. The page ends the alert at its end time, also without a message of the server.

**Send test** needs the Alerts layer on stream in an output.
**Mute alerts** and **Skip** always work while the panel shows the alerts layer.
The OBS dock also has them, so the owner can always stop the alerts.

Each control sends `POST /api/overlay/alerts`. See [Alert controls](api.md#alert-controls).
When the server refuses a control, a message tells the cause, and the screen reader reads it.
For example, a test during the mute gets a message that tells the owner to stop the mute first.
The page uses its own text for each refusal code, in the language of the page.

## OBS dock

The OBS dock is a small page with the live controls, for a custom browser dock in OBS.
The streamer changes the stream there and does not go to a browser.
The dock has these parts of the studio screen in one column.
The parts are the poll, the topics, the message banner, the chat with its pause, and the activity.
The chat of the dock also shows the support events.

The activity of the dock has the alert controls and the list of the studio screen:

- **Mute alerts** is beside the title.
- **Test alert** and **Skip alert** are in one row below the title. **Skip alert** works while an alert is on stream.
- Each row of the list has **Replay**, with the same rules as on the studio screen.

The dock shows the alert on stream in one line. Its rows have no details line, and the part has no link to **Streamer tools**.
Each control of the dock sends `POST /api/dock/<handle>/alerts` with the dock key.
It is usable from a width of 300 pixels. It scrolls in its panel.

An action in the dock shows on the studio screen at once, and an action there shows in the dock at once.
When an action fails, the dock shows a message with the cause, as the studio screen does.
The dock does not show the picture, the channel health, and the layout. For those, use **Streamer tools** in a browser.

### Dock link

The panel **OBS setup** of the studio screen has a closed section, **Control your stream from inside OBS**. It is the third link.
**Create dock link** makes a private link: `https://<origin>/@<handle>/dock?key=<key>`.
The link shows one time. The server keeps only the SHA-256 hash of the key.

In OBS, open `Docks`. Select `Custom Browser Docks`, and paste the link.

The link gives control of the stream. Keep the dock off screen: do not capture it in a scene, and do not share the link.
**Regenerate dock link** makes a new key. The old link stops at once, and each open dock shows that its link does not work.

### What the dock key allows

The dock page has no session. Each call of the dock to the server has the dock key in the `X-SB-Dock-Key` header.
The key allows only these changes:

- The switch for the poll results, and the end of the voting of a poll.
- The text and the style of the message banner.
- The **Hide after** time of the message banner.
- For the poll, the topic, and the message banner: the state on air, the picked item, and the QR code.
- For the topic card: the comment on the card, the text of the comment on stream, and **Stop replying**.
  The dock has no session, so its card shows each comment in the original text.
- For the alerts: the state, a test alert, the mute, a skip of the alert on stream, and a replay of a support event.
  The key does not change the rules of the alerts. A test and a replay use the write quota of the owner.
  The key does not start the count of the goal again.

The server refuses each other change with `403`: the layout, the outputs, the chat, the characters, the links, and the layouts.
The dock key is not a session. It gives no access to the account, to channel management, or to an overlay link.

The dock key and the overlay keys are different keys in different tables.
An overlay key never opens the dock and never allows a control action. The dock key never opens the overlay as an OBS source.
A wrong key, a page that does not exist, and a suspended page get the same answer.

In the live room and in the activity feed, a dock has the seat and the data of the owner.
It uses one of the 10 priority seats. See [live capacity](live-room-capacity.md).
The dock link sends no `Referer`.
