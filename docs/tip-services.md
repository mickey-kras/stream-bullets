# Tip services

This record gives the decision for direct tips (#1048).
StreamBullets never holds money. A creator connects a tip service that they already use.
The service sends a signed notification for each tip. StreamBullets checks the notification and then uses it for alerts, goals, and reports.

The server part is in place: the ledger, the webhook, and the event (see [Implementation](#implementation)).
A later change adds the owner controls and the changes to Terms, Privacy, and the README.

## Decision

- StreamBullets has no checkout, no wallet, and no payouts. The tip service takes the payment and pays the creator.
- Version 1 supports **Ko-fi** and **Buy Me a Coffee**. Both send an HTTPS POST for each payment, and the receiver can check each POST.
- **Throne** is the next service. It signs each POST. Before we add it, a real delivery must answer two questions. See [Throne](#throne).
- StreamElements, Streamlabs, Patreon, and Tipeee are not in version 1. See [Options compared](#options-compared).
- One verified notification makes one ledger entry and one recognition event. A second delivery of the same notification makes no second entry. A replay of an alert makes no ledger entry.
- A refund or a dispute counts only when the service reports it. Of the version 1 services, only Buy Me a Coffee reports refunds.
- Each amount keeps the currency of the service. StreamBullets converts no currency.

## Options compared

| Service | How it sends tips | How the receiver checks it | Stable ID for duplicates | Refunds | Result |
| --- | --- | --- | --- | --- | --- |
| Ko-fi | HTTPS POST for each payment | A verification token in the body | `message_id`, the same on each retry | Not sent | Version 1 |
| Buy Me a Coffee | HTTPS POST for each event | HMAC-SHA256 of the raw body | `data.id`, the payment ID | `donation.refunded` | Version 1 |
| Throne | HTTPS POST for each gift or contribution | Ed25519 signature with a public key of Throne | `event_id`, see [Throne](#throne) | Not sent | Next |
| StreamElements | WebSocket only | A channel JWT that the creator copies | Not checked | Not checked | Not in version 1 |
| Streamlabs | Socket API only | A socket token from the API | Not checked | Not checked | Not in version 1 |
| Patreon | Webhooks for members | Not checked | Not checked | Not checked | Not in version 1 |
| Tipeee | REST API to read donations | Not checked | Not checked | Not checked | Not in version 1 |

StreamElements and Streamlabs send no signed HTTP POST. Their events come through a socket that stays open.
Each page would need an open socket in its Durable Object for all of the day, also when the creator is not live.
The token of the socket gives access to all events of the account, not only the tips. Thus we do not keep these tokens.

Patreon sells memberships, not single tips. Tipeee has a read API, and we found no push notification for it.

## Ko-fi

The creator pastes the webhook URL of their StreamBullets page into Ko-fi. The creator then copies the verification token of Ko-fi into StreamBullets.

- **Delivery:** an HTTPS POST for each payment. The body is a form with one field, `data`. This field holds JSON.
- **Retries:** Ko-fi sends again when the receiver does not return 200. Each retry has the same `message_id`.
- **Check:** compare `verification_token` from the body with the stored token, in constant time.
- **Duplicates:** the key is `message_id`.
- **Types:** version 1 counts `type: "Donation"` only. Other types, such as `Subscription`, `Shop Order`, and `Commission`, get 200 and make no entry.
- **Refunds:** Ko-fi sends no notification for a refund. The creator refunds in Ko-fi, PayPal, or Stripe. Thus the reports do not show Ko-fi refunds.

Fields that StreamBullets keeps:

| Field | Use |
| --- | --- |
| `message_id` | Key for duplicates |
| `timestamp` | Time of the payment |
| `type` | Only `Donation` counts |
| `amount`, `currency` | Amount, as a decimal string, and its currency |
| `from_name` | Name in the alert |
| `message` | Text in the alert |
| `is_public` | When `false`, the alert shows no name and no message |

StreamBullets does not keep `email`, `url`, `shipping`, `shop_items`, `tier_name`, or `kofi_transaction_id`.

## Buy Me a Coffee

The creator adds a webhook in Buy Me a Coffee with the StreamBullets URL. The creator selects `donation.created` and `donation.refunded`. The creator then copies the signing secret of that webhook into StreamBullets.

- **Delivery:** an HTTPS POST with JSON. The envelope has `event_id`, `type`, `live_mode`, `created`, `attempt`, and `data`.
- **Retries:** up to 4 more times, after 15, 30, 45, and 60 minutes. Each retry adds 1 to `attempt`. After 10 failures in sequence, Buy Me a Coffee turns the webhook off and sends an email to the creator.
- **Check:** compute HMAC-SHA256 of the raw body with the signing secret. Compare the hex result with the `x-signature-sha256` header, in constant time. Check the raw body before the JSON parse.
- **Secret change:** a new secret in Buy Me a Coffee stops the old one at once. The creator must paste the new secret into StreamBullets.
- **Duplicates:** the key is `data.id`, the payment ID. Do not use `event_id`: each delivery try has a new `event_id`, and test events always have `1`.
- **Test events:** an event with `live_mode: false` gets 200 and makes no entry.
- **Refunds:** `donation.refunded` makes a refund entry. The refund uses `data.id` and the kind `refund` as its key. Thus a refund that comes first, or two times, still makes one entry.
- **Other events:** the 14 other event types get 200 and make no entry. Thus they do not count as failures.

Fields that StreamBullets keeps:

| Field | Use |
| --- | --- |
| `data.id` | Key for duplicates |
| `data.created_at`, `data.refunded_at` | Time of the payment and of the refund |
| `data.amount`, `data.currency` | Amount and its currency |
| `data.application_fee` | Fee, shown only because the service reports it |
| `data.supporter_name` | Name in the alert |
| `data.support_note` | Text in the alert |
| `data.note_hidden` | When `"true"`, the alert shows no message |

StreamBullets does not keep `supporter_email`, `supporter_id`, or `transaction_id`.

## Throne

Throne is the next service. It signs each POST with Ed25519.
The public key is on the help page of Throne. Thus the creator pastes no secret.

- **Delivery:** an HTTPS POST with JSON. The envelope has `contract_version`, `event_id`, `event_type`, and `data`. The receiver must answer in 10 seconds.
- **Check:** the signed message is the `X-Signature-Timestamp` header, a `.`, and the raw body. The `X-Signature-Ed25519` header holds the signature in hex.
- **Account:** all creators share one Throne key. Thus the check must also compare `data.creator_id` with the Throne account that the creator connected.
- **Types:** `gift_purchased` and `contribution_purchased` are payments. `gift_crowdfunded` tells that a gift is complete. It must make no entry, because its contributions are already in the ledger.
- **Refunds:** Throne sends no refund event.

Before we add Throne, a real delivery must answer these questions:

- The page calls `event_id` a "unique delivery ID", but it also tells receivers to remove duplicates with it. Does a retry keep the same `event_id`?
- The page gives `1099` as $10.99, and it also says "smallest currency unit × 100". Is the unit the minor unit for all currencies, also for currencies without cents?

## Ledger and recognition event

- The webhook URL is `/hooks/tips/:service/:key`. The `key` is a random value of 32 bytes for each page and each service. The database keeps a SHA-256 hash of the key, not the key.
- The creator can make a new URL. The old URL then stops at once.
- The Worker encrypts the secret of the service with `CHANNEL_TOKEN_KEYS`, as it does for channel tokens. See [channel connections](channel-connections.md).
- The ledger has a unique key: page, service, external ID, and kind (`tip` or `refund`).
- The Worker writes the ledger entry first, with `delivered_at` empty. Then it sends the recognition event to the `ChannelIngest` object of the page, and it sets `delivered_at` after the object accepts the event.
- The ID of the recognition event comes from the ledger key. The object removes a support event that has an ID that it knows. It keeps an ID for at most 15 minutes (`SEEN_TTL_MS`). On a busy page, the count limit `SEEN_MAX` can remove an ID before that. But `SEEN_MAX` holds all IDs of 10 minutes at the highest admitted rate. Thus a second send of the same event in 10 minutes shows no second alert.
- A delivery of an entry that the ledger has gets 200. If `delivered_at` of that entry is empty and the entry is less than 10 minutes old, the Worker sends the event again first. Thus a retry of the service repairs a send that failed after the write.
- A scheduled task runs each minute. It sends the events of entries that stay without `delivered_at` for one minute. Thus a send that failed also gets a repair when the service sends no retry.
- No send happens after an entry is 10 minutes old. The object then possibly no longer knows the ID, so a late send can show a second alert. Such an entry has no alert, but it stays in the ledger and in the reports.
- A replay of an alert uses the stored event. It writes nothing to the ledger.
- The amount is an integer in micros of the currency, as for the other money kinds: 1 000 000 is one unit. The currency is an ISO 4217 code.
- The Worker does not use floating-point numbers for money. It parses the decimal text with integer arithmetic. It refuses an amount with more than 6 decimals, and an amount that is not positive.
- The test of the implementation must send the same notification two times. Then it must replay the alert. It must find one ledger entry and one recognition event.
- A second test must make the send to the object fail after the ledger write. A retry of the same notification must then send the event one time, and set `delivered_at`.

## Security

- Refuse a body larger than 64 KiB before any other work.
- For a service that signs the raw body (Buy Me a Coffee, Throne), check the signature before the JSON parse.
- Ko-fi puts its `verification_token` in the JSON of the `data` form field. Thus the Worker reads the form and parses that JSON first, with the 64 KiB limit. It then compares the token before it reads any other field, writes anything, or sends anything. A parse error gets 400.
- Compare tokens, HMAC values, and URL keys in constant time.
- Use a rate limit for each IP address and for each URL. Each call to a valid URL counts against the limit of the URL. Only a refused call counts against the limit of the address. The services send from a few shared addresses, so a valid notification must not use up that limit.
- An unknown URL gets 404. A failed check gets 401. A failed check makes no entry and no event.
- An event type that version 1 does not use gets 200. Thus the service does not count it as a failure and does not turn the webhook off.
- The logs have the service, a fixed code, and the HTTP status. They never have a token, a secret, a signature, a name, a message, an email address, or an amount.

## Data

The supporter name and the message are viewer content. They show on the stream, as chat messages do.

- StreamBullets keeps only the fields in the tables of each service.
- When the supporter asked for privacy (`is_public: false` on Ko-fi, `note_hidden: "true"` on Buy Me a Coffee), the alert and the reports do not show that data.
- A page delete removes its ledger entries and its tip events.

## Not applicable

The tip service is the processor of the payment. Thus these questions apply to the tip service and not to StreamBullets:

- The age of the supporter.
- Payouts to the creator.
- Tax on the tip and tax forms.
- The seller of record.
- Card data. StreamBullets never sees it.

## Currencies

- Each entry keeps the currency code that the service sent.
- StreamBullets converts no currency. Reports and goals show one total for each currency.
- A fee shows only when the service reports it. Of the version 1 services, only Buy Me a Coffee reports a fee.

## Before release

Terms, Privacy, and the payments line in the README must change before the release of the feature. The implementation change updates them, not this record.

## The open questions

The owner gave these answers:

- A goal with an amount counts only the tips in the currency of the goal. Today no goal counts money, so nothing changes yet.
- The ledger keeps the message for 90 days. The hourly cleanup then removes it. The amount stays.
- A Buy Me a Coffee test event shows no test alert. It makes no entry. The test path of the alerts has no sample for a tip.

## Implementation

- `drizzle/0059_tip_ledger.sql` makes the tables `tip_connections` and `tip_ledger`. Each row goes with its page: a page delete removes it.
- `app/server/tip-connections.server.ts` makes a URL, makes a new URL, and saves the secret. The owner API of the later change uses these functions.
- `app/server/tip-webhooks.server.ts` checks each notification. `app/server/tip-ledger.server.ts` writes the ledger and sends the event.
- Only the tip route of the Worker sends to the object path `/tip`. That path takes only a live tip event. The routes of the owner and of the dock never forward to it.
- When the event of a new tip does not reach the object, the Worker answers 503. The service then sends the notification again.
- The scheduled repair runs each minute (`* * * * *`), apart from the hourly jobs.
- A failed send sets `attempted_at`. The repair sends entries without a failure first. After them, it sends the entry with the oldest failure. Thus entries that keep failing do not fill each batch.
- A refund makes a ledger entry and no event. A report or a goal has no negative event.
- A suspended page takes in no tip event. The ledger still keeps the tip.

A later change must still add these parts:

- A tip makes no alert. The alert rules have no kind for a tip. That needs an icon and a label in the overlay.

## Reports

A stream report reads the ledger each time that the server sends it (issue #1049). See [Direct tips](stream-reports.md#direct-tips).

- The report keeps no copy of the ledger. Thus a later refund shows in the report of its tip.
- The report shows the tips, the fees, the refunds, and the net amount of each currency. It converts no currency.
- A refund counts in the report of its tip. The time of the refund does not matter.
- A fee shows only when the service reports it. The report says when some tips have no fee.
- No version 1 service reports a payout or a dispute. Thus the report shows none.
- The report has totals only. It never shows the name or the message of a supporter.
- The recorder of a stream does not count a direct tip. Thus the support of the platforms does not change.

## Facts not checked

The official documentation does not give these facts. Check them before a change that depends on them.

- Whether Ko-fi keeps the same `kofi_transaction_id` on each retry. For this reason, the key is `message_id`.
- Whether `data.amount` of Buy Me a Coffee is the amount before the fee.
- Whether `data.application_fee` of Buy Me a Coffee includes the fee of the card processor.
- The meaning of each value of `supporter_name_type` of Buy Me a Coffee.
- The retry schedule of Throne.
- The two Throne questions in [Throne](#throne).
- The signature of Patreon webhooks.
- Whether Tipeee sends push notifications.

## Sources

- Ko-fi webhooks: <https://help.ko-fi.com/hc/en-us/articles/360004162298>
- Ko-fi refunds: <https://help.ko-fi.com/hc/en-us/articles/7733731935773>
- Buy Me a Coffee webhooks: <https://help.buymeacoffee.com/en/articles/15743173>
- Buy Me a Coffee webhook schema: <https://cdn.buymeacoffee.com/assets/integrations/bmc-webhooks-openapi.json>
- Throne webhooks: <https://help.throne.com/en/articles/15935990-how-do-i-set-up-webhook-integration>
- StreamElements WebSockets: <https://docs.streamelements.com/websockets>
- Streamlabs Socket API: <https://dev.streamlabs.com/docs/socket-api>
- Patreon API: <https://docs.patreon.com/>
- TipeeeStream API: <https://api.tipeeestream.com/api-doc/>
