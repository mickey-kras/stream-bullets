# StreamBullets plugin for Stream Deck

This folder has the StreamBullets plugin for Elgato Stream Deck (issue #1037).
For the keys and the setup of a streamer, see [Stream Deck](../docs/obs-setup.md#stream-deck).
For the API of the keys, see [OBS dock](../docs/api.md#obs-dock).

| Part | Files |
| --- | --- |
| Manifest, pictures, and property inspectors | `com.streambullets.deck.sdPlugin/` |
| Keys | `src/plugin.ts` |
| Dock link and the call of a key | `src/dock-link.ts`, `src/deck-client.ts` |
| Actions and answers of the API | `../app/lib/stream-deck.ts` |
| Tests | `../tests/stream-deck-plugin.test.ts`, `../tests/overlay-key.test.ts` |
| Marketplace listing | `marketplace/` |

## Build

The plugin needs Node.js 24. The build reads `app/lib/stream-deck.ts` and its `zod` from the repository root.

1. Install the packages at the repository root: `pnpm install`.
2. Go to the folder of the plugin: `cd streamdeck`.
3. Install the packages of the plugin: `npm ci`.
4. Build the plugin: `npm run build`. Rollup writes `com.streambullets.deck.sdPlugin/bin/plugin.js`.
   If `com.streambullets.deck.sdPlugin/THIRD_PARTY_NOTICES.md` is out of date, the build stops.
   After a dependency change, run `node ../scripts/third-party-notices.ts --stream-deck` and review the diff.
5. Check the manifest: `npm run validate`.
6. Make the file for the Marketplace: `npm run pack`. The CLI writes `dist/com.streambullets.deck.streamDeckPlugin`.

To try the plugin on your computer, run `npx streamdeck link com.streambullets.deck.sdPlugin`. Restart the Stream Deck app.

## Rules

- The plugin keeps the dock link in the global settings of Stream Deck. It sends the key only in the `X-SB-Dock-Key` header.
- A log line has the action, the reason, and the code of a refusal. It never has the link or the key.
- The server finds the topic, the poll, and the alert of each key. The plugin keeps no state of the stream.
- The UUIDs in the manifest never change after the first release. Stream Deck removes a key with a changed UUID.

## Pictures

- The key and action pictures are the Lucide icons of the web app (ISC license, `imgs/lucide-LICENSE.txt`), in the colors of the brand.
- The plugin icon, the category icon, and the Marketplace pictures use the StreamBullets logo of `public/favicon.svg`.
- The property inspectors use sdpi-components 4.0.1 by Corsair Memory Inc. (MIT license, `ui/sdpi-components-LICENSE.txt`).
  It includes Lit (BSD-3-Clause license, `ui/lit-LICENSE.txt`). `npm run build` downloads it from the release tag on GitHub and checks its SHA-256.
  Git does not keep the file. The packed plugin has it.
