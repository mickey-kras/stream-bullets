# Marketplace listing

The owner of StreamBullets submits the plugin in the Elgato Maker Console.
The Marketplace guidelines ask for the pictures in this folder: read 2026-11-29 on docs.elgato.com.

| Field | Value |
| --- | --- |
| Product type | Stream Deck plugin |
| File | `dist/com.streambullets.deck.streamDeckPlugin`, from `npm run pack` |
| Name | StreamBullets |
| Price | Free |
| App icon | `app-icon.png`, 288 × 288 px |
| Thumbnail | `thumbnail.png`, 1920 × 960 px |
| Gallery | `gallery-1-keys.png`, `gallery-2-toggles.png`, `gallery-3-setup.png`, each 1920 × 960 px |
| Links | Website: https://streambullets.com. Privacy: https://streambullets.com/privacy. Setup: the section "Stream Deck" of `docs/obs-setup.md`. |

## Description

The Marketplace accepts at most 1,500 characters.

```text
Run your StreamBullets stream from Stream Deck. Six keys do the live controls of your StreamBullets page:

- Next topic: put the oldest new topic of your viewers on stream.
- Reveal results: show or hide the results of the poll on stream.
- Close voting: end the voting of the poll on stream.
- Take off air: take the poll, the topic, the message banner, or all three off air.
- Mute alerts: stop the alerts on stream, or let them play again.
- Replay alert: play the newest alert again.

Reveal results and Mute alerts show their state on the key. Each key shows a check mark when the action works, and a warning mark when it does nothing.

Setup: in StreamBullets, open Streamer tools, then Overlay, then Add to OBS. Make the dock link, and paste it into one StreamBullets key. Each key uses that link. A new dock link stops the keys until you paste it again.

You need a StreamBullets streamer page and Stream Deck 7.1 or newer.
```

## Release notes 1.0.0

```text
First release: Next topic, Reveal results, Close voting, Take off air, Mute alerts, and Replay alert.
```
