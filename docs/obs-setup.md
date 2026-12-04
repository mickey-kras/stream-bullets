# OBS setup for the overlay

This guide is for a streamer who uses OBS Studio for the first time.
In the **Live Studio** section of **Streamer tools**, **OBS setup** shows the same steps in a closed section:
`First time in OBS? Set it up step by step`.

The names of OBS menus and fields are in English, as OBS shows them in that language.
The names agree with these sources, read on 2026-11-25:

- The OBS knowledge base, [Browser Source](https://obsproject.com/kb/browser-source): `URL`, `Width`, and `Height`.
- The Twitch help page [Dual Format Streaming on Twitch](https://help.twitch.tv/s/article/dual-format-vertical-video): `Settings`, `Stream`, `Enhanced Broadcasting`, and `Additional Canvas`. Twitch asks for OBS Studio 32.0.0 or newer for Dual Format.

The plugin names in this guide are examples. A different plugin that adds a vertical canvas or more outputs also works.

## Add the overlay

1. In **Add to OBS**, make the link of the horizontal output and copy it.
2. In OBS, in the `Sources` list, select `+`. In the menu, select `Browser`. Give the source a name.
3. Paste the link into `URL`. Set `Width` to 1920 and `Height` to 1080. Select `OK`.
4. Drag the new source to the top of the `Sources` list. It must be above your game and your camera.
5. If your layout has the camera frame, keep your camera below the overlay source.
   Move the camera and change its size until it fills the window of the frame.
   See [Camera frame](overlay-composition.md#camera-frame).
6. To do a check, select `Start test` in **On stream**. Sample data shows in each layer in OBS.

The overlay background is transparent. You do not need custom CSS.

## Add the vertical output

The vertical output is optional. Use it for a vertical stream, or for the vertical view of Twitch.

1. Install a plugin that adds a vertical canvas to OBS. An example is Aitum Vertical.
2. In **Add to OBS**, make the link of the vertical output and copy it.
3. In the vertical canvas, add a `Browser` source with this link. Set `Width` to 1080 and `Height` to 1920.
4. Keep your camera below the overlay source in the vertical canvas too.

The two outputs are on stream at the same time. Each output has its own layout.
See [Outputs](overlay-composition.md#outputs) and [Layouts](overlay-composition.md#layouts).

## Choose which platforms get each output

1. Twitch gets the horizontal output.
   To send the vertical output to Twitch too, open `Settings` in OBS. Open `Stream`.
   Select `Enhanced Broadcasting`, and select your vertical canvas in `Additional Canvas`.
2. To stream to YouTube and Kick together with Twitch, install a plugin that adds more outputs.
   An example is Aitum Multistream. Add one output for each platform.
3. For a vertical stream on a different platform, add one more output in that plugin.
   Select the vertical canvas for this output.
4. In the **Channels** section of **Streamer tools**, make sure that each channel shows as connected.

Twitch adds its own chat to its vertical view. Thus a chat layer in a vertical output for Twitch is not necessary.

## Add the dock

The dock is optional. It puts the live controls in a panel of OBS.

1. In **Add to OBS**, open the section `Control your stream from inside OBS`. Make the dock link and copy it.
2. In OBS, open `Docks`. Select `Custom Browser Docks`.
3. Give the dock a name, and paste the link into `URL`.
4. Keep the dock off screen: do not capture it in a scene.

See [OBS dock](streamer-tools.md#obs-dock).

## Stream Deck

The StreamBullets plugin for Stream Deck is optional. It puts six live controls on the keys of an Elgato Stream Deck (issue #1037).
The plugin uses the dock link. It has no other password or account.
It needs Stream Deck 7.1 or newer, on macOS 13 or newer, or on Windows 10 or newer.

1. Install the StreamBullets plugin from the Elgato Marketplace.
2. Make the dock link, as in [Add the dock](#add-the-dock), and copy it.
3. In the Stream Deck app, open the category `StreamBullets`. Drag a key onto your Stream Deck.
4. Select the key. Paste the dock link into `Dock link`. Each StreamBullets key uses this one link.

| Key | Action |
| --- | --- |
| `Next topic` | Puts a topic of your viewers on stream: the oldest new topic that was not on stream. |
| `Reveal results` | Shows the results of the poll on stream, or hides them. The key has a gold background while the results show. |
| `Close voting` | Ends the voting of the poll on stream. |
| `Take off air` | Takes a layer off air: the poll, the topic, the message banner, or the three layers. Select the layer in `Layer`. |
| `Mute alerts` | Stops the alerts on stream, or lets them play again. The key has a gold background while the alerts do not play. |
| `Replay alert` | Plays the newest alert again. |

- A key does the same action as the button in the dock. The action shows in **Live Studio** and in the dock at once.
- After a press, the key shows a check mark. When the action did nothing, the key shows a warning mark.
  For example, each new topic was on stream, the topic layer has no place on a grid, or the poll takes no votes.
- `Reveal results` and `Mute alerts` read the state of the stream when they appear, and after each press of a StreamBullets key.
  A change in **Live Studio** or in the dock shows on the key after the next press.
- **Regenerate dock link** stops the keys at once. Each key then shows the warning mark. Paste the new link into `Dock link`.
- The Stream Deck app keeps the dock link on your computer, as a setting of the plugin. A key setting does not hold it.

For the API of the keys, see [OBS dock](api.md#obs-dock).

## Related sections

- The rule of Twitch about chat from other platforms has its own closed section in **Add to OBS**.
  See [Twitch chat only](overlay-composition.md#twitch-chat-only).
- For the size of each source, see [OBS browser source](overlay-composition.md#obs-browser-source).
