# Test environment

The test URL is `https://test.streambullets.com`.
The production deployment and its quality gates run separately.
Test data is synthetic. Never copy production data or secrets here.

## Initial setup

Use the same setup as production: GitHub holds the deployment token.
Cloudflare holds the application secrets.

Create the GitHub environment `test` with `CLOUDFLARE_API_TOKEN`.
A repository secret with that name also works.
The token needs access to the test Worker, D1, R2, and custom domain.

Set these secrets on the Cloudflare Worker `stream-bullets-test`:

| Secret | Value |
| --- | --- |
| `BETTER_AUTH_SECRET` | A new random value with at least 32 characters. |
| `TEST_ACCESS_SECRET` | A different random value with at least 32 characters. |

Use the Worker's **Settings > Variables and secrets**, or Wrangler:

```sh
pnpm exec wrangler secret put BETTER_AUTH_SECRET --name stream-bullets-test
pnpm exec wrangler secret put TEST_ACCESS_SECRET --name stream-bullets-test
```

Wrangler can create the Worker before its first application deployment.
Keep both values separate from production secrets.
Deployments preserve the secrets already stored in Cloudflare.

Restrict deployment access to the owner and approved maintainers.
Store the access secret in approved secret storage.
Share it with authorized assistants through a private session.
Never put it in URLs, issues, logs, or screenshots.

The test deployment uses these resources:

| Resource | Test value |
| --- | --- |
| Worker | `stream-bullets-test` |
| D1 | `stream-bullets-test`, ID `e475eb5b-db31-43bd-8692-5926711e8faa` |
| R2 | `stream-bullets-test-images` |
| Durable Objects | `PollRoom` in the test Worker namespace. |
| Rate limits | Namespace `1003`. |
| Custom domain | `test.streambullets.com`, attached on deployment. |

The test database contains `test_environment_identity` with its database ID.
This marker is configuration. Reset does not remove it.
The application cannot create the marker.
Do not add it to production migrations or the production database.
Check the marker only in the test database:

```sh
pnpm exec cf d1 query e475eb5b-db31-43bd-8692-5926711e8faa --sql 'SELECT id FROM test_environment_identity'
```

If the marker is missing, restore it only in that test database:

```sh
pnpm exec cf d1 query e475eb5b-db31-43bd-8692-5926711e8faa --sql "CREATE TABLE IF NOT EXISTS test_environment_identity(id TEXT PRIMARY KEY); INSERT OR IGNORE INTO test_environment_identity VALUES ('e475eb5b-db31-43bd-8692-5926711e8faa');"
```

If the database ID changes, update `cloudflare.config.ts`, `scripts/check-test-deployment.ts`, and the deployment workflow before use.

## Deploy a revision

1. Open **Actions > Deploy to test > Run workflow**.
2. Select the branch to deploy. Leave the commit SHA blank to use that branch.
3. To deploy a specific commit, enter its full 40-character SHA.
   The selected revision must contain both the runtime and deployment changes.
4. Check the deployment summary for the URL and commit.

The workflow runs type checks, lint, coverage, and a test build.
It checks the compiled bindings before it applies test migrations.
Deployment keeps the secrets in Cloudflare and records the selected commit.
A response check verifies the deployed commit.
Use `pnpm build:test` and `node scripts/check-test-deployment.ts` to check bindings locally.

## Sign in and reset

Open `/__test` and enter the test access secret.
Seed the fixtures before the first login.
Choose a fixture account to create a normal application session.

| Account | State |
| --- | --- |
| `signedout` | Guest access after the secret check. |
| `viewer`, `other_viewer` | Ordinary users in separate browser sessions. |
| `owner`, `other_owner` | Owners of `test_host` and `other_host`. |
| `admin` | Verified synthetic email in the test admin list. |
| `pending`, `approved`, `rejected` | Streamer applications in each supported state. |
| `frozen_owner`, `suspended_owner` | Owners of restricted pages. |

### Discussion fixtures

Each fixture community has three topics, one open poll, and one closed poll with results.
`test_host` has more content: see [feature fixtures](#feature-fixtures).
One topic has a thread of three comments.
One topic has a comment with formatted text and a reply with a long link.
The seed adds mention comments and notifications to `test_host` and `other_host`.
The author of the comment causes the notification.

| Account | Community | Notification | From | State |
| --- | --- | --- | --- | --- |
| `viewer` | `test_host` | Mention | `other_viewer` | Unread |
| `viewer` | `test_host` | Reply | `owner` | Read |
| `viewer` | `other_host` | Reply | `other_owner` | Unread |
| `other_viewer` | `other_host` | Mention | `viewer` | Read |
| `other_viewer` | `other_host` | Reply | `owner` | Unread |
| `owner` | `test_host` | Reply | `other_viewer` | Unread |
| `other_owner` | `other_host` | Reply | `other_viewer` | Read |
| `other_owner` | `other_host` | Mention | `owner` | Unread |

One comment from `owner` in `other_host` replies to `other_viewer` and mentions `other_owner`.
The held posts add one unread notification for `owner` and one for `admin`.
The other accounts start with an empty inbox.
A second seed keeps the read state that a tester changed.
It does not restore the notifications of a comment that a tester edited or removed.
Reset restores each fixture and clears the notification rate limits of the fixture accounts.

### Feature fixtures

The seed gives `test_host` data for each feature. `other_host` has none of it, so use that page to check the empty states.

| Feature | Fixture |
| --- | --- |
| Schedule | A live stream, a stream with a game and a topic, a weekly series, a canceled stream, and two past streams. One past stream has a recording. |
| Community and support | Three cards and two support links. |
| Discussion | A topic with an answered question, an edited comment with likes, a removed comment with a reply, and an open question. |
| Polls | A poll with custom labels, an ended poll without published results, and two Mash Battles: one ready to start and one finished. |
| Content reports | Three open reports about two items, one dismissed report, and one resolved report. |
| Review queue | A held topic, poll, Mash Battle, comment, and edit, and a comment that may need support. |
| Blocked accounts | `rejected` cannot post on `test_host`. It can post on `other_host`. |
| Stream reports | A report with three platforms, and a report of a stream without connected channels. |
| Chat violations | One chatter with a ban recommendation, and one with a single violation. |
| Ideas | One idea in each state on the official board, and one held idea for `admin`. |

The dates are relative to the time of the seed. After some days the live stream is over.
Reset to get current dates: a second seed does not change the fixtures that exist.

The secret does not change an account's permissions.
Use separate browser contexts to test separate accounts.
Choose `signedout` to clear the application session and keep test access.

Reset removes synthetic fixture data and recreates it.
It invalidates fixture sessions. Sign in again after reset.
Revision watermarks keep replacement data newer than the data in open overlays.
Configuration and resource bindings remain separate from resettable data.
Do not reset while another tester uses the environment.

### Sample chat

**Send sample chat to test_host** on `/__test` sends one batch of sample chat to the activity feed of `test_host`.
The batch has messages from each platform, with Unicode text, an emote, a badge, and a command.
The messages are live, like messages from a connected channel.
Each batch has new message identifiers, so you can send it again.
The feed keeps a message for 10 minutes. A reset does not remove the batch.

The action reads no provider and needs no channel connection.
The sample chat has a command, but the [chatbot](chat-bot.md) posts nothing in the test deployment.
The test deployment has the `CHANNEL_INGEST` binding for this action. Without the binding, the answer is `503`.
In all other deployments, the feed object answers `404`.

To see the chat, sign in as `owner` and open the **Live Studio** section of **Streamer tools**.
Put the chat layer on stream, and create the overlay link.
Open the link in the same browser, because the test deployment needs the test access cookie.

**Send a sample support event to test_host** sends one support event to the same feed: LanternFox gives 5 Twitch subscriptions.
The event is live, like an event from a connected channel, and it counts for the goal.
It shows in the chat and in **Activity** of the **Live Studio** section and of the dock.
If the Alerts layer is on stream and a page of `test_host` is open, it also shows an alert.
Each event has a new identifier, so you can send it again. The same checks as for the sample chat apply.

## Authorization checks

The authorization model has viewers, page owners, and administrators.
Applications use the pending, approved, and rejected states.
Page states include active, frozen, and suspended.
There is no separate moderator role.

Check both independent communities with separate owner and viewer sessions.
Check the topics, replies, votes, polls, suggestions, and overlays.

A viewer can create a poll on an owner's page.

A viewer must not edit an owner's page, end an owner's poll, or reveal its results.
One owner must not control the other owner's page or overlay.
A non-admin must not review applications or do admin actions.
Frozen pages stay public and read-only. Public views hide suspended pages.
Test security keys for admins through the normal enrollment and step-up flows.

## Isolation and limits

Test login requires the exact test environment, origin, secret, and database marker.
Missing or incorrect settings reject access.
Production rejects test secrets and test login requests.

The servers of Claude and ChatGPT, and the Codex CLI, have no access cookie. The MCP endpoint, the OAuth discovery documents, and the
token and revocation endpoints answer them without it ([assistant integration](assistant-integration.md)).
Each of them needs a token, an authorization code, or gives nothing secret.
Authorization and consent stay behind the cookie: sign in with a fixture account before you connect an assistant.

OAuth credentials, channel webhook secrets, channel token keys, email bindings, and heartbeat URLs must stay outside test.
The check rejects each of them, so a test deployment with one of them answers 503.
Test deployments disable cron. Tests use synthetic channels, viewers, and email recipients.
Provider account linking, provider photos, and delivery need separate live-provider checks.
Translation uses the real Workers AI model of the account and counts toward the daily translation limit of test.

The test build does not inherit production D1, R2, or Durable Object state.
Never change test bindings to production resource IDs.
The compiled binding check rejects those changes before deployment.
