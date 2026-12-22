# Page speed

A streamer page has five tabs, a topic list, and a topic detail.
Each tab, sort, filter, and topic has its own address.
A change of address runs the page loader again.
This page tells how that change stays fast and correct.

## Page loader

The page loader is in `app/routes/streamer.tsx`.
Each D1 read waits only for the reads that it needs.

1. The session and the streamer row load first. The other reads need the streamer.
2. Then the other reads load in parallel. They are the board, the open entry, the schedule, and the cards.
   The support links, the admin check, and the page participation also load in this step.
3. When the board and the entry are ready, the entry translations start.
4. When the schedule and the cards are ready, the page translations start.

The board loads with the view of the address.
A link to an entry names the view of that entry, so this board is almost always correct.
When the entry is of the other kind, the loader loads the board of that kind again.
A missing entry gives 404, and the loader discards its board read.

Before this change, a tab switch had about seven sequential D1 round trips.
The measured time of one page load on production was 0.36 to 1.8 seconds.
The board API alone answered in about 0.12 seconds.

## Browser cache of page loads

All responses of the site are `no-store`.
Thus the browser discards a prefetch, and `<Link prefetch>` does not help.
The page keeps its own short cache in memory instead: `app/lib/page-preload.ts`.

| Rule | Value |
| --- | --- |
| Data shown with no refresh | Up to 5 seconds old (`FRESH_MS`) |
| Data shown at once, then refreshed | Up to 60 seconds old (`KEEP_MS`) |
| Addresses kept | 30 (`MAX_KEPT`) |
| Preloads in flight | 4 (`MAX_PRELOADS`) |

### When a preload starts

- A mouse pointer rests on a tab, a topic, or an idea filter for 60 ms.
- A keyboard focus moves to one of these links.
- A press starts on one of these links. On a phone, the press comes before the tap.
- The browser asks for less data (`Save-Data`): no preload starts.

A preload runs as a router fetcher with the `preload=1` parameter.
The client loader keeps the data and gives the fetcher no data.
Thus a failed preload never shows an error page.
The page removes the fetcher when its load ends.
The router reloads mounted fetchers after each revalidation, and a removed fetcher does not reload.

### When the cache serves a navigation

- The address is in the cache and its data is not older than `KEEP_MS`.
- A preload of the address is in flight. The navigation waits for it and does not start a second load.
- The data names the viewer of the page.

### When the cache does not serve

- The address is on the screen. This is a revalidation, for example after an action, and it reads the server.
- The kept load failed. The navigation loads the address and shows its own result.
- The API client sent a write (`requestJson` in `app/components/api.ts`). Each write forgets the whole cache. The cache does not keep a load that was in flight during the write.
- The viewer changed. The page forgets the cache.

### Server time

The page clocks start from `serverNow`.
A cached copy moves `serverNow` forward by its age, as the [anonymous cache](../app/server/anonymous-cache.server.ts) of the server does.

### Load on the server

A preload is a normal public page read.
Public reads have no per-address quota.
For a signed-out visitor, the server anonymous cache keys a preload as its address: the `preload` parameter does not count.
Only intent starts a preload. The page does not preload all tabs when it opens.

## Tests

- `tests/page-preload.test.ts` tests each cache rule.
- `tests/route-ui-boundaries.test.ts` tests the board choice of the loader.
- `tests/e2e/page-preload.spec.ts` tests that a hovered tab and a hovered topic open with no load of their own.
