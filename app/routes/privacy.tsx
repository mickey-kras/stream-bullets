import { canonicalMeta } from "../lib/seo";
import type { ReactNode } from "react";
import { Link, useLoaderData, type LoaderFunctionArgs, type MetaArgs } from "react-router";
import { signupPolicy } from "../signup-policy";
import { LegalDocument, type LegalSection } from "../components/common";
import { contactEmails, legal, legalPlaceholdersRemain, type LegalDetails } from "../legal";
import { paths } from "../lib/shell";
import { legalLoader } from "../server/legal.server";

export function loader(args: LoaderFunctionArgs): LegalDetails {
  const details: LegalDetails = legalLoader(args);
  return {
    ...details,
    policyEffectiveDate: legalPlaceholdersRemain(details) ? details.policyEffectiveDate : signupPolicy.privacyVersion,
  };
}

export function meta({ matches }: MetaArgs) {
  return [
    ...canonicalMeta(matches, "/privacy"),
    { title: "Privacy Policy · StreamBullets" },
    { name: "description", content: "What personal data StreamBullets collects, why, and how you control it." },
  ];
}

const mail: ReactNode = <a href={`mailto:${legal.contactEmail}`}>{legal.contactEmail}</a>;
const support: ReactNode = <a href={`mailto:${contactEmails.support}`}>{contactEmails.support}</a>;

const sections = (legal: ReturnType<typeof loader>): readonly LegalSection[] => [
  {
    id: "who-we-are",
    title: "Who is responsible",
    body: (
      <>
        <p>
          StreamBullets is run by {legal.operatorName}, an individual based in {legal.operatorCountry} (“we”, “us”). We
          are the controller of the personal data described in this policy.
        </p>
        <p>Contact {mail} for privacy questions and requests.</p>
      </>
    ),
  },
  {
    id: "data-we-collect",
    title: "Data we collect",
    body: (
      <>
        <h3>From your sign-in provider (Google, Twitch, TikTok or Instagram)</h3>
        <ul>
          <li>Your display name, and your email address and whether the provider verified it.</li>
          <li>
            TikTok and Instagram do not share an email address. An account made with them has no contact email: we store
            an internal placeholder that is never shown and never receives mail. Such an account cannot be an
            administrator account.
          </li>
          <li>Your provider account ID and a link to your provider profile picture.</li>
          <li>
            Sign-in tokens from the provider. We store them encrypted and use them only to complete sign-in. Sign-in
            never posts to, or reads anything else from, your Google, Twitch, TikTok or Instagram account.
          </li>
        </ul>
        <h3>From channels a streamer connects (Twitch, YouTube or Kick)</h3>
        <p>
          A streamer can connect their own channels in Streamer tools. This is separate from sign-in. For each connected
          channel we keep:
        </p>
        <ul>
          <li>
            The platform, the channel ID and the channel name, the permissions granted, and the connection status.
          </li>
          <li>
            Access and refresh tokens from the platform, encrypted with keys kept apart from the database. We use them
            to identify your channel and receive chat and moderation events for your overlay. On Kick, these are chat
            messages and ban events. On Twitch, they include deleted messages, chat clears and moderation actions. We
            also import upcoming streams from Twitch and YouTube. Access is read-only for your channel, unless you turn
            on the chatbot or moderation for it.
          </li>
          <li>
            The chatbot is off for each channel until you turn it on in Streamer tools. When it is on, the platform asks
            you for one more permission: to post chat messages as your account. On YouTube this permission also allows
            other changes to the channel. The chatbot uses it only to post. It answers the commands !topic, !poll and
            !schedule with the title of the topic, the poll or the next stream on your page, and a link to your page. It
            also posts the replies of your own commands and the messages of your timers. We keep these texts with the
            settings of your page until you delete them or the page. To stop it, turn it off in Streamer tools. To
            remove the permission, also remove StreamBullets in the settings of the platform.
          </li>
          <li>
            Moderation in Live chat is also off for each channel until you turn it on. When it is on, the platform asks
            you for the permission to delete chat messages and to time out and ban viewers as your account. On YouTube
            this is the same permission as for posting. We use it only when you delete a message, or time out or ban its
            sender, in Live or in the OBS dock, and when an automatic filter that you turned on finds a message with a
            link, a blocked word, too many capitals or the same text again. For each action we keep a moderation record
            with the platform, the action, the filter and the length of a timeout. It has no message text and no viewer
            ID. To find repeated text, we keep the last messages of each viewer in memory for one minute, and never
            store them.
          </li>
          <li>
            The AI check of live chat is also off until you turn it on. When it is on, Cloudflare Workers AI reads the
            text of each new chat message of a viewer, also of a viewer without a StreamBullets account, and says
            whether it breaks a safety category: violence and threats, sexual content, harassment and hate, or spam and
            scams. Messages of the streamer and of moderators, and commands of the characters game, are not checked. A
            flagged message does not show on the overlay, and Live lists it for the streamer. If the streamer chose it,
            we also delete the message and time out its sender as the streamer’s account: 30 minutes, then 2 hours, then
            24 hours for repeated violations in the same stream. Automation never bans. We do not store the message
            text. For each flagged message we keep a violation record with the sender’s platform user ID and display
            name, the category, the decision and the time, for 90 days. The streamer sees these records in the stream
            report and in a list of repeat violators. A message about suicide or self-harm is not a violation: it does
            not show on the overlay, Live shows it to the streamer as possibly needing support, and we never delete it,
            time out its sender or keep a record of it. We do not use chat messages to train AI models, and Cloudflare
            does not keep the text for this model.
          </li>
        </ul>
        <p>
          While a channel is connected, its chat passes through the service to the streamer’s overlay: each message’s
          text, the sender’s platform user ID, name, colour and badges, and moderation events such as deletions and
          bans. This includes chat from viewers who have no StreamBullets account. We keep at most the last 100
          messages, so an overlay can recover after a reconnect. An overlay never gets a message older than 10 minutes,
          and we delete it from storage within one more minute. A deleted message, or a message from a banned or
          timed-out user, leaves that buffer at once. To recognize repeated deliveries, we keep message and delivery
          IDs, without their text, for up to 16 minutes. We do not keep a chat history.
        </p>
        <p>
          When the chatbot is on, it gives each viewer at most one answer to a command each minute. For this it keeps
          the platform user ID of a viewer who used a command in memory for one minute, without the message text.
        </p>
        <p>
          If the streamer turns on the characters layer, each chatting viewer gets a character on the overlay. For this
          character playground we keep a list of viewers: the platform user ID, the display name, an activity score and
          the time of the last message, but no message text. We keep a viewer on this list for up to 30 minutes after
          their last message. When a viewer is banned or timed out, we keep their platform user ID until the ban or
          timeout ends, or for 30 minutes if it has no end, so their character stays off. When the streamer turns the
          characters layer off, we delete the list at once, or at the latest within a minute.
        </p>
        <p>
          While a streamer is live on a connected channel, or during a scheduled stream, we make a stream report for the
          streamer. A report has counts only: chat messages, removed messages, people in chat, first-time and returning
          viewers, poll votes, featured topics, and support such as follows, subscriptions, gifts and Super Chats as the
          platform reports them, also in steps of 5 minutes. It has no names, no platform user IDs and no message text.
          To count people, and to tell first-time from returning viewers, we keep a keyed one-way hash of the platform
          user ID of each viewer who chats or supports with their name. The key is different for each streamer page and
          stays on our server. The streamer never sees a hash, and it is not in any data export. A supporter who asked
          to stay anonymous is only counted. We keep a hash for 90 days after the viewer’s last stream on that page, and
          for 30 days on YouTube. To count featured topics, we keep the topic and the time each time the streamer puts a
          topic on stream, for 3 days.
        </p>
        <p>
          If the streamer’s stream goal counts chatters or votes, we keep a keyed one-way hash for each viewer or vote
          it counted, so each counts one time. A hash has no platform user ID or account ID, and the key changes with
          each new count. We delete the hashes when the streamer starts a new count, and 30 days after the goal last
          counted someone new. The goal keeps only its total.
        </p>
        <p>
          The streamer’s schedule shows the scheduled streams of a connected Twitch or YouTube channel: for each stream
          its title, start, end and link. We read public and unlisted YouTube broadcasts, not private ones. We read them
          again when the streamer opens the schedule, and about every 6 hours. A scheduled stream that a platform no
          longer lists leaves the schedule, unless the streamer edited it. We also keep the Twitch category of each
          stream and the address of its picture: the YouTube thumbnail or the cover of the Twitch category. Our server
          loads each picture once, keeps a small copy, and shows you that copy, so your device does not contact Twitch
          or YouTube for the schedule. A copy goes when no scheduled stream uses it any more: for YouTube, at the latest
          30 days after the last read.
        </p>
        <h3>From tip services a streamer connects (Ko-fi or Buy Me a Coffee)</h3>
        <p>
          StreamBullets processes no payments and holds no money. A streamer can connect their own Ko-fi or Buy Me a
          Coffee account in Streamer tools. The tip service is the payment processor, and its own terms and privacy
          policy apply to the payment. It sends us a notice of each tip. For the connection we keep a one-way hash of
          the private webhook address, the verification token or signing secret of the service, encrypted with keys kept
          apart from the database, and when the connection was made and last changed. For each tip we keep:
        </p>
        <ul>
          <li>
            the name and the message of the supporter, unless the supporter asked the tip service for privacy. Then we
            keep no name, or no message, as the service reports it;
          </li>
          <li>the amount and its currency, and the fee where the service reports it (Buy Me a Coffee only);</li>
          <li>the payment ID at the service, the time of the payment, and the time we received the notice;</li>
          <li>a refund, where the service reports it (Buy Me a Coffee only).</li>
        </ul>
        <p>
          We do not keep the email address of the supporter, their account ID at the service, or their payment details.
          We never see card data. The streamer sees the tip in Streamer tools. The alert on the overlay shows the name
          and the amount, never the message.
        </p>
        <h3>YouTube channels</h3>
        <p>
          The YouTube connection uses YouTube API Services. By connecting a YouTube channel, you agree to the{" "}
          <a href="https://www.youtube.com/t/terms">YouTube Terms of Service</a>. Google’s handling of your data follows
          the <a href="https://policies.google.com/privacy">Google Privacy Policy</a>. StreamBullets’ use and transfer
          to any other app of information received from Google APIs will adhere to the{" "}
          <a href="https://developers.google.com/terms/api-services-user-data-policy">
            Google API Services User Data Policy
          </a>
          , including the Limited Use requirements. You can disconnect the channel in Streamer tools at any time. You
          can also remove StreamBullets’ access in your{" "}
          <a href="https://security.google.com/settings/security/permissions">Google security settings</a>.
        </p>
        <p>
          When you register with Google or Twitch, we try to import your provider profile picture as your initial
          avatar. If the import fails, we use the default Space explorer picture.
        </p>
        <p>You can replace or remove the photo in Your profile. Later sign-ins do not replace your chosen picture.</p>
        <h3>From an AI assistant you connect (Claude, ChatGPT or Codex)</h3>
        <p>
          You can connect your account to Claude (Anthropic), or to ChatGPT or Codex (OpenAI), from that assistant. On
          our consent page you see what the assistant can read, and you choose what it can do. When you connect one, we
          keep:
        </p>
        <ul>
          <li>
            The connection: the assistant, the permissions you gave it, and when you gave them. We store its sign-in
            tokens only as one-way hashes.
          </li>
          <li>
            A record of each change that the assistant makes for you: the assistant, the action, the request key of the
            assistant, the topic, poll or comment that the action made or changed, and the time.
          </li>
          <li>
            If the assistant changes your overlay: a copy of your overlay layers and layouts from before its last
            change, so that you can put them back. A layout that it replaces on stream is saved to your layouts, as in
            Live.
          </li>
        </ul>
        <p>
          The assistant can read the topics, polls, comments and overlay settings of your page, and Ideas for
          StreamBullets. What it reads includes the display names and the text of people who posted on your page. It
          never gets email addresses, sign-in tokens or your overlay key. It reads only when you ask it for help in a
          conversation. We do not send it data on our own, and we do not watch your stream for it. It can act only with
          the permissions that you select on the consent page: publish replies and Ideas suggestions in your name;
          create and close polls and put a poll or topic on stream; show or hide overlay layers, select a layout and
          restore your overlay.
        </p>
        <h3>What you give us</h3>
        <ul>
          <li>Your display name if you change it, the preset picture you pick, and any avatar image you upload.</li>
          <li>
            Your age and terms acknowledgement: its time, the minimum age, and the policy versions you accepted. This
            private record is self-declared eligibility, not verified age. We do not collect your date of birth.
          </li>
          <li>
            Your language and your Accessibility &amp; display settings, if you choose them. Signed in, we keep them
            with your account; signed out, they stay in cookies in your browser. Signed in, we also keep the languages
            you read, if you choose them, so their content shows without a translation.
          </li>
          <li>Topics, polls, comments, replies, votes, reactions, and likes.</li>
          <li>
            The time of your latest vote on each poll. Stream reports use it to count the votes during a stream; a
            report has counts only, not who voted. We remove the time 7 days after the vote and keep the vote.
          </li>
          <li>
            The text of a comment before each edit, with the time it was written and edited. Only the owner of the page
            and administrators can see it. Other readers see only the newest text and the label Edited.
          </li>
          <li>Mash Battle taps: how many times you tapped for your side, and whether you used assisted tapping.</li>
          <li>
            For streamers: your handle, page name, about text, page logo, avatar, page background, stream schedule,
            community cards, support links, and overlay settings.
          </li>
          <li>
            Ideas and bug reports on the official StreamBullets page. Browser and page details go with a bug report only
            if you tick the box to include them. They never include personal data.
          </li>
          <li>
            For the streamer waitlist: the channel links and note you send. Administrators see these with your name and
            email.
          </li>
          <li>Reports you make about content, and messages you send us.</li>
        </ul>
        <h3>Created when you use the service</h3>
        <ul>
          <li>
            Session records: a random session token, when it was created and expires, your IP address, and your
            browser’s user agent.
          </li>
          <li>
            Rate-limit counters. Sign-in limits use your IP address. Other limits use your account ID or a one-way hash
            of your IP address.
          </li>
          <li>
            Live poll connections. To cap connections per person, the live service counts open connections per IP
            address in memory. It does not store them.
          </li>
          <li>Technical metadata for uploaded images, such as type, size, and upload time.</li>
          <li>
            Browser push, only if you turn it on in a browser: the address that the push service of the browser gave it,
            the keys that encrypt each message for that browser, and when you turned it on. We keep up to five browsers
            for each account. Your notification switches, in-app, push and email, are stored with your account.
          </li>
          <li>
            Notification emails, only if you turn them on: how often you want them, the time of the last one, and a
            random code for the link that stops them.
          </li>
          <li>
            Votes on the <Link to={paths.ai}>For AI agents</Link> page: the vote, the day, and a keyed one-way hash
            (HMAC) of your IP address and that day. We never store the IP address itself, and hashes from different days
            cannot be linked to each other.
          </li>
          <li>
            Moderation records: when an administrator freezes or suspends a streamer page, or resolves reports, we
            record the action, the reason, an optional note, whether the owner was told, and which administrator acted.
            When a streamer or an administrator blocks or unblocks an account on a page, or an administrator restricts
            an account or lifts a restriction, we record the same details for that account.
          </li>
          <li>
            Page blocks: when a streamer or an administrator blocks an account on a streamer page, we store the page,
            the account, the time, who added the block, an optional reason, and whether it came from the page or the
            report queue. The streamer of that page and administrators can see the block. The blocked account sees that
            it cannot post on that page.
          </li>
          <li>
            Account restrictions: when an administrator restricts an account, we store the account, the reason, the
            time, and which administrator acted. The restricted account sees that it cannot post.
          </li>
          <li>
            Translations of reports: to show a reported text to an administrator in their language, we keep a machine
            translation of the reported text, made with Cloudflare Workers AI in our Cloudflare account.
          </li>
          <li>
            AI review of posts: before a new topic, poll, Mash Battle or comment, or a comment edit, appears on a
            streamer page, Cloudflare Workers AI reads its text and says whether it may break a safety category:
            violence and threats, sexual content, harassment, hate or personal data of others, or spam and scams. Posts
            of the page owner are not checked. A clean post appears at once. A flagged post is held: we store its text,
            the author, the page, the category and the time, and only the author and the streamer of that page can see
            it until the streamer approves it, removes it, or blocks the author. The author sees it as awaiting review,
            without the category. A post about suicide or self-harm is held the same way, but the streamer sees it as
            possibly needing support, not as a violation, and nothing counts it against the author. Automation never
            removes a post, blocks or bans: only the streamer decides. If the check fails, the post appears unchecked.
            On our official Ideas board, our administrators review held posts in place of the streamer. To show a held
            post to the streamer in their language, we can keep a machine translation of it. We do not use posts to
            train AI models, and Cloudflare does not keep the text for this model.
          </li>
          <li>
            For administrators only: the security keys they register (public key, name, usage counter) and when each
            session last confirmed a key.
          </li>
        </ul>
        <p>
          The database counts completed sign-ins, streamer applications, and first votes and topic submissions. We keep
          daily totals for 90 days. These totals contain no account identifiers, IP addresses, page URLs, or user
          content. Two flags on your account prevent repeated first-vote and first-topic counts; they are included in
          your data export and removed with your account. We do not count clicks, and we do not use advertising trackers
          or build advertising profiles.
        </p>
      </>
    ),
  },
  {
    id: "purposes",
    title: "Why we use it and our legal bases",
    body: (
      <>
        <p>Under the EU and UK GDPR we rely on these legal bases:</p>
        <div className="legal-table">
          <table>
            <thead>
              <tr>
                <th scope="col">Purpose</th>
                <th scope="col">Legal basis</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  Create and run your account, keep you signed in, show your content, count votes, run polls and
                  streamer pages, and review waitlist applications.
                </td>
                <td>Contract: we need it to give you the service you asked for (Art. 6(1)(b)).</td>
              </tr>
              <tr>
                <td>
                  Show the tips that the tip service of a streamer reports: in Streamer tools, in alerts on the overlay,
                  and in the records of the streamer.
                </td>
                <td>
                  Contract with the streamer (Art. 6(1)(b)), and legitimate interests in showing the support that a
                  supporter sent for the stream (Art. 6(1)(f)).
                </td>
              </tr>
              <tr>
                <td>
                  Let an AI assistant that you connect read your page and act for you with the permissions that you give
                  it, and keep a record of what it changed.
                </td>
                <td>Contract: you ask us to connect the assistant (Art. 6(1)(b)).</td>
              </tr>
              <tr>
                <td>
                  Send browser push notifications of the kinds that you select to the browsers where you turn push on.
                </td>
                <td>
                  Contract: you ask us to send them (Art. 6(1)(b)). Your browser also asks for your permission first.
                </td>
              </tr>
              <tr>
                <td>
                  Send a weekly or daily email with your unread notifications of the kinds that you select to the
                  verified email address of your account.
                </td>
                <td>
                  Contract: you ask us to send them (Art. 6(1)(b)). Each email has a link that stops all of them without
                  a sign-in.
                </td>
              </tr>
              <tr>
                <td>Keep the service secure: sessions, rate limits, abuse and spam prevention, and fixing errors.</td>
                <td>Legitimate interests in a safe, working service (Art. 6(1)(f)).</td>
              </tr>
              <tr>
                <td>Count completed actions on the server to see whether core features work for visitors.</td>
                <td>Legitimate interests in measuring use of the service (Art. 6(1)(f)).</td>
              </tr>
              <tr>
                <td>
                  Handle reports, moderate content and streamer pages (freeze or suspend them), check new posts with the
                  AI review and hold flagged posts for the streamer, block accounts on a page, restrict accounts, tell
                  page owners about decisions, and enforce the Terms.
                </td>
                <td>
                  Legitimate interests in protecting users and the service (Art. 6(1)(f)), and legal obligations where
                  they apply.
                </td>
              </tr>
              <tr>
                <td>
                  Answer lawful orders from authorities, keep records the law requires, and handle your privacy
                  requests.
                </td>
                <td>Legal obligation (Art. 6(1)(c)).</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p>
          Where we rely on legitimate interests, we have weighed them against your rights. You can object at any time
          (see <a href="#your-rights">Your rights</a>).
        </p>
      </>
    ),
  },
  {
    id: "public",
    title: "What other people can see",
    body: (
      <p>
        Your display name, avatar, and the content you post are public on the streamer page where you post them.
        Streamer pages and overlays are public. Your email address, sign-in tokens, IP address, and session details are
        never shown publicly. Administrators can see the email address of people who apply to the streamer waitlist and
        the details of reports. A frozen streamer page stays public but read-only. A suspended page is hidden from
        everyone except its owner and administrators. Support links a streamer adds are public on their page. A tip
        alert on the overlay shows the name of the supporter, unless they asked for privacy, and the amount. The AI
        interest counter shows only totals. A reply, suggestion or poll that an AI assistant publishes for you shows
        your name, as if you published it yourself.
      </p>
    ),
  },
  {
    id: "recipients",
    title: "Who we share data with",
    body: (
      <>
        <p>We do not sell or rent your personal data, and we do not share it for advertising.</p>
        <ul>
          <li>
            <strong>Cloudflare, Inc.</strong> hosts the service as our processor. It runs the application (Workers), the
            database (D1), image storage (R2), live updates (Durable Objects), and the network that protects the site.
            Cloudflare Workers AI processes text to translate comments, topics, polls, page descriptions, community
            cards and stream listings. Translation can start automatically after publication, in a scheduled job, or
            when a reader requests it. We store translations with the corresponding content. The titles of unlisted
            YouTube broadcasts are not sent for translation. When a streamer turns on the AI check of live chat, Workers
            AI also classifies new chat messages for safety, with no storage of the text. Workers AI also classifies new
            topics, polls, Mash Battles, comments and comment edits for safety before they appear (AI review of posts).
          </li>
          <li>
            <strong>Google</strong>, <strong>Twitch</strong>, <strong>TikTok</strong> and <strong>Instagram</strong>{" "}
            (Meta) handle sign-in. When you sign in, the provider you chose learns that you use StreamBullets. Their own
            privacy policies apply to what they do.
          </li>
          <li>
            <strong>Twitch</strong>, <strong>Google</strong> (YouTube) and <strong>Kick</strong> send the chat of
            channels that a streamer connects. They learn that the channel uses StreamBullets.
          </li>
          <li>
            <strong>Twitch</strong> serves the emote images in chat. The OBS overlay and the composition preview on the
            overlay control page load these images directly from the Twitch image CDN (static-cdn.jtvnw.net), which
            receives the IP address of the device that shows them. We send no referrer and no key with these requests.
          </li>
          <li>
            <strong>Google</strong> (YouTube) plays the YouTube videos that people link in topics and comments. The page
            loads the player of each linked video from youtube-nocookie.com as soon as it shows the topic or the
            comment. YouTube then receives the IP address of your device, the address of our site and details of your
            browser. In this privacy-enhanced mode, YouTube says it stores no cookies until you play the video. The{" "}
            <a href="https://policies.google.com/privacy">Google Privacy Policy</a> applies to the player.
          </li>
          <li>
            Cloudflare Email Routing forwards mail you send to {contactEmails.support} or {legal.contactEmail}. If email
            notices are turned on, Cloudflare also sends a streamer an email when an administrator freezes or suspends
            their page. If you turn on notification emails, Cloudflare sends them from {contactEmails.notifications} and
            processes your email address and the text: the names of the people who replied to you or mentioned you, and
            the titles of topics and polls. We add no tracking pixels and no tracked links. When an email
            bounces, or you report it as spam, Cloudflare blocks more emails to that address and we turn them off.
          </li>
          <li>
            Support links take you to the provider’s own site, such as Ko-fi or Patreon. We send them nothing. What you
            do there is between you and that provider. StreamBullets never handles payments.
          </li>
          <li>
            <strong>Ko-fi</strong> and <strong>Buy Me a Coffee</strong> send us the notice of each tip when a streamer
            connects them. We send them nothing. They process the payment, and their own terms and privacy policies
            apply to it.
          </li>
          <li>
            <strong>Anthropic</strong> (Claude) and <strong>OpenAI</strong> (ChatGPT and Codex), only if you connect
            them to your account. When you ask your assistant for help, it gets the results of what it reads or changes:
            content of your page, with the display names and the text of the people who posted there. It gets no email
            address, sign-in token or overlay key. Anthropic and OpenAI are not our processors. You share this data with
            your own assistant, and the terms and privacy policy of that provider, or of your workspace, apply to what
            it does with the data.
          </li>
          <li>
            The push service of your browser, only if you turn on browser push: Google (Chrome and browsers built on
            it), Mozilla (Firefox), Apple (Safari) or Microsoft (Edge). It delivers each message to your browser. The
            message is encrypted for your browser, so the push service cannot read it. It learns the address of your
            browser, the time and the size of each message, and that the message comes from StreamBullets. It keeps an
            undelivered message for up to one day. The privacy policy of that provider applies.
          </li>
          <li>Authorities, courts, or advisers, only when the law requires it or to protect rights and safety.</li>
          <li>A successor, if the service is ever transferred. We will tell you before that happens.</li>
        </ul>
      </>
    ),
  },
  {
    id: "transfers",
    title: "International transfers",
    body: (
      <p>
        Cloudflare runs a global network, so your data can be processed in countries outside your own, including the
        United States. For transfers out of the EU, EEA, UK, or Switzerland, we rely on Cloudflare’s data processing
        terms. These include the EU Standard Contractual Clauses, the UK addendum, and Cloudflare’s certification under
        the EU-US Data Privacy Framework and its UK and Swiss extensions. Contact us for a copy of the safeguards. If
        you connect an AI assistant, its provider can process what the assistant reads in other countries, such as the
        United States, under its own terms with you.
      </p>
    ),
  },
  {
    id: "retention",
    title: "How long we keep data",
    body: (
      <ul>
        <li>
          <strong>Sessions</strong> expire 7 days after your last activity, or when you sign out. An hourly task deletes
          expired sessions.
        </li>
        <li>
          <strong>Sign-in state</strong> (used to protect the sign-in redirect) expires after 10 minutes and is deleted
          after use or by the hourly task.
        </li>
        <li>
          <strong>Rate-limit records</strong> are deleted about 24 hours after their last use.
        </li>
        <li>
          <strong>Channel connections</strong> and their tokens stay until the streamer disconnects the channel or
          deletes the account. Disconnecting or deleting the account deletes the tokens, removes the event
          subscriptions, and asks the platform to revoke access. A YouTube connection is also removed 7 days after we
          find that its access ended, or when its channel data was not read again from YouTube for 30 days. While an
          overlay is open, we read it again each day; without an open overlay, we find an ended access within 30 days.
          Scheduled streams read from YouTube are deleted when we could not read them again for 30 days. Chat passing
          through for overlays stays for at most 11 minutes, and IDs of deliveries already received stay for at most 16
          minutes. The viewer list of the character playground keeps each viewer for at most 30 minutes after their last
          message, and a ban or timeout until it ends.
        </li>
        <li>
          <strong>Tips</strong>: the hourly task removes the message of a tip 90 days after we received it. The rest of
          the record stays until the streamer deletes the page or the account. A disconnect of the tip service deletes
          its webhook address and its secret at once, and keeps the tips that came in.
        </li>
        <li>
          <strong>AI assistant connections</strong> stay until you disconnect the assistant in Your profile or delete
          your account. A disconnect deletes the connection and its tokens, and the assistant loses access at once. An
          access token ends after one hour. A refresh token ends 30 days after it was issued, and each use replaces it.
          The hourly task deletes expired tokens. The records of the changes that an assistant made stay with your
          account until you delete it. The copy of your overlay for a restore is deleted when you restore it or
          disconnect the assistant, and the next overlay change of the same assistant replaces it.
        </li>
        <li>
          <strong>Browser push</strong>: a browser stays until you turn push off in it, sign out in it, or delete your
          account, or until its push service tells us that the browser left. When you turn push on in a sixth browser,
          we delete the oldest one.
        </li>
        <li>
          <strong>Notification emails</strong>: we keep no copy of an email. The settings, the time of the last email and
          the code of the stop link stay until you delete your account.
        </li>
        <li>
          <strong>AI interest votes</strong> are deleted after 30 days by the hourly task.
        </li>
        <li>
          <strong>The time of a poll vote</strong> is removed 7 days after the vote by the hourly task. The vote itself
          stays, as your other content does.
        </li>
        <li>
          <strong>Stream reports</strong> are deleted 365 days after the stream ended by the hourly task. The streamer
          can delete a report earlier. The hashes of viewers that a report counts are deleted 90 days after the viewer’s
          last stream on that page (30 days on YouTube), when the streamer disconnects that channel, or when the
          streamer deletes the account. The record of a topic put on stream is deleted after 3 days.
        </li>
        <li>
          <strong>AI check records</strong> of live chat (platform user ID, display name, category, decision and time)
          are deleted 90 days after the message by the hourly task. A record leaves the list of repeat violators at once
          when the streamer bans the viewer. Deleting the page deletes its records.
        </li>
        <li>
          <strong>Earlier texts of an edited comment</strong> are deleted 90 days after the edit by the hourly task.
          Removing the comment or deleting the account deletes them at once.
        </li>
        <li>
          <strong>Moderation records</strong> stay as an audit log so we can answer appeals and lawful requests. They
          hold the decision and its reason, not copies of your content.
        </li>
        <li>
          <strong>Held posts</strong> of the AI review stay until the streamer approves or removes them, or the author
          deletes them, and at most 90 days: the hourly task then deletes them, and nothing publishes them. Deleting the
          page, the author’s account, the topic or poll, or the edited comment deletes them at once.
        </li>
        <li>
          <strong>Page blocks</strong> stay until the streamer or an administrator removes the block, or until the
          streamer page or the blocked account is deleted.
        </li>
        <li>
          <strong>Account restrictions</strong> stay until an administrator lifts the restriction, or until the account
          is deleted.
        </li>
        <li>
          <strong>Translations of reported text</strong> are deleted 30 days after they are made by the hourly task.
          Deleting the account of the author deletes them at once.
        </li>
        <li>
          <strong>Your content</strong> stays until you, the page owner, or an administrator deletes it, or until you
          delete your account.
        </li>
        <li>
          <strong>Your account</strong> and everything linked to it stay until you delete the account. Deletion removes
          your profile, preferences, sessions, sign-in links, content, votes, reactions, Mash Battle taps, uploaded
          images, streamer page with its logo, schedule, community cards, support links, channel connections, tip
          service connections and tips, AI assistant connections with their records, waitlist application, security
          keys, and reports.
        </li>
        <li>
          <strong>Reports</strong> stay open until an administrator decides. We keep a resolved report for one year as a
          moderation record, then delete it. If the author of reported content deletes their account, the report keeps
          only the decision, not a copy of their text.
        </li>
        <li>
          <strong>Request and error logs</strong> stay in Cloudflare Workers Logs for up to 7 days. Then Cloudflare
          deletes them.
        </li>
        <li>
          <strong>Backups:</strong> the database keeps point-in-time recovery history for up to 30 days. Deleted data
          leaves that history within 30 days. We do not restore deleted accounts from it.
        </li>
      </ul>
    ),
  },
  {
    id: "your-rights",
    title: "Your rights",
    body: (
      <>
        <p>Under the EU and UK GDPR, you have the right to:</p>
        <ul>
          <li>
            <strong>Access and portability:</strong> get a copy of your data. Use{" "}
            <strong>account menu → Your data → Download my data</strong> for a machine-readable JSON file.
          </li>
          <li>
            <strong>Rectification:</strong> change your display name and picture in{" "}
            <Link to={paths.profile}>Your profile</Link>, and your streamer page in Edit your page. Ask us to fix
            anything else.
          </li>
          <li>
            <strong>Erasure:</strong> use <strong>account menu → Your data → Delete my account</strong>. Deletion is
            immediate and cannot be undone. You can also delete single posts at any time.
          </li>
          <li>
            <strong>Restriction:</strong> ask us to pause use of your data while we check a complaint.
          </li>
          <li>
            <strong>Objection:</strong> object to processing based on legitimate interests.
          </li>
          <li>
            <strong>Withdraw consent:</strong> where we ask for consent, you can withdraw it at any time.
          </li>
          <li>
            <strong>Complain</strong> to a data protection supervisory authority, for example the one where you live or
            work. In the UK this is the Information Commissioner’s Office (ico.org.uk).
          </li>
        </ul>
        <p>
          If your chat appears in a connected channel and you have no StreamBullets account, email {mail} with the
          platform, channel, your handle and the approximate time. We may ask you to verify that handle. We can then
          also delete the hash that stream reports of that channel keep for you. For requests about a StreamBullets
          account, email {mail} from the address on your account. If your account has no email address (TikTok or
          Instagram sign-in), tell us your display name and we will check it another way. We answer within one month.
          For complex requests we can extend this by two more months, and we will tell you why. We may ask you to
          confirm your identity. A request to delete data that we read from a connected YouTube channel is different: we
          delete that data within 7 days.
        </p>
        <p>We do not make decisions about you based solely on automated processing, and we do not profile you.</p>
      </>
    ),
  },
  {
    id: "california",
    title: "California privacy rights",
    body: (
      <>
        <p>
          If you live in California, the CCPA as amended by the CPRA gives you extra rights. In the last 12 months we
          collected these categories of personal information, from the sources and for the purposes described above:
        </p>
        <ul>
          <li>Identifiers: name, email address, account IDs, and IP address.</li>
          <li>
            Internet or other electronic activity: sessions, user agent, votes, reactions, and posts on the service.
          </li>
          <li>Audio, electronic, or visual information: images you upload.</li>
          <li>
            Sensitive personal information: account sign-in data and channel connection tokens (provider tokens). We use
            them for sign-in, account security and the channel features described above.
          </li>
        </ul>
        <p>
          We do not sell your personal information and we do not share it for cross-context behavioral advertising. We
          have not done so in the last 12 months. We do not knowingly sell or share data of people under 16.
        </p>
        <p>
          You can ask to know what we collect, use, and disclose; to delete it; and to correct it. Use Your data, or
          email {mail}. An authorized agent can act for you with your signed permission. We verify requests by matching
          them to your account email and answer within 45 days. We will not treat you differently, charge you more, or
          give you a worse service because you used these rights.
        </p>
      </>
    ),
  },
  {
    id: "age",
    title: "Age limit and children",
    body: (
      <p>
        StreamBullets is not for anyone under {legal.minimumAge}. You must be {legal.minimumAge} or older to create an
        account. We do not knowingly collect data from children, including children under 13 as defined by the US COPPA.
        If we learn that someone under {legal.minimumAge} has an account, we delete the account and its data. Parents
        and guardians can also contact {mail} about a child’s messages from a connected streaming platform, even if the
        child has no StreamBullets account.
      </p>
    ),
  },
  {
    id: "cookies",
    title: "Cookies and local storage",
    body: (
      <>
        <p>
          Sign-in and security use first-party cookies. Language and display cookies remember settings you choose. We do
          not use analytics or advertising cookies. Third-party sign-in providers apply their own policies when you
          visit them.
        </p>
        <div className="legal-table">
          <table>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Purpose</th>
                <th scope="col">Duration</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <code>__Host-stream-bullets.session_token</code>
                </td>
                <td>Keeps you signed in. HTTP-only, so page scripts cannot read it.</td>
                <td>7 days, renewed while you use the site. Deleted when you sign out.</td>
              </tr>
              <tr>
                <td>
                  <code>__Secure-stream-bullets.state</code>
                </td>
                <td>
                  Protects the sign-in redirect against forgery. The matching PKCE code verifier stays on our server.
                </td>
                <td>5 minutes. Deleted when sign-in finishes.</td>
              </tr>
              <tr>
                <td>
                  Cloudflare security cookies, such as <code>__cf_bm</code>
                </td>
                <td>Set by Cloudflare only if its bot protection is active, to tell people from bots.</td>
                <td>Up to 30 minutes.</td>
              </tr>
              <tr>
                <td>
                  <code>sb_locale</code>
                </td>
                <td>Remembers the language you picked. Set only when you pick one.</td>
                <td>1 year.</td>
              </tr>
              <tr>
                <td>
                  <code>sb_prefs</code>
                </td>
                <td>
                  Remembers your Accessibility &amp; display settings, so text size and contrast apply before the page
                  shows. Set only when you change a setting.
                </td>
                <td>1 year.</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p>
          On local HTTP development servers the cookie names have no <code>__Host-</code> or <code>__Secure-</code>{" "}
          prefix. On phones that ask for motion access, the home page stores <code>stream-bullets:tilt-declined</code>{" "}
          in local storage if you refuse, so it does not ask again. It remains until you clear site data.
        </p>
        <p>
          Session storage keeps the last streamer page for the back link (<code>sb.lastContent</code>), scroll
          positions, discussion drafts and reply targets, and focus information for the language picker. While
          reconnecting a channel, it remembers the pending action, platform and owner so you can finish after signing in
          again. The action expires after ten minutes and is removed when read. These browser copies stay in the tab for
          its session. You can remove them using your browser’s site data settings.
        </p>
        <p>
          If you turn on browser push, the browser registers our service worker (<code>/sw.js</code>) and keeps the push
          subscription of the site. The worker only shows the notifications and opens their page. It stays until you
          remove the site data, and the subscription ends when you turn push off or sign out.
        </p>
      </>
    ),
  },
  {
    id: "security",
    title: "How we protect data",
    body: (
      <ul>
        <li>All traffic uses HTTPS. Session cookies are secure, HTTP-only, and limited to this site.</li>
        <li>Every change needs a valid session and must come from this site, which blocks cross-site attacks.</li>
        <li>Provider sign-in tokens and channel connection tokens are encrypted in the database.</li>
        <li>Owner and permission checks run on the server. Only administrators can review applications and reports.</li>
        <li>Rate limits slow down abuse. The general limiter keys on a one-way hash of your IP address.</li>
        <li>
          An AI assistant gets access only through OAuth with the permissions you select. Each connection can make at
          most 60 calls a minute, and we check on each call that you did not disconnect it.
        </li>
        <li>
          Cloudflare Workers Logs record each request: the method and URL, the response status, the timing, the request
          headers, and the request data that Cloudflare adds, such as the Ray ID and the approximate location. They also
          record error details: the error class, the code location, and the Ray ID. Our error logs do not hold request
          bodies or the content you post.
        </li>
      </ul>
    ),
  },
  {
    id: "changes",
    title: "Changes to this policy",
    body: (
      <p>
        We will update the effective date at the top when this policy changes. For important changes we will show a
        notice on the site before they take effect. Earlier versions are available on request.
      </p>
    ),
  },
  {
    id: "contact",
    title: "Contact",
    body: (
      <p>
        Email {mail} for privacy questions, requests, or complaints. For anything else, write to {support}. You can also
        read the <Link to="/terms">Terms of Service</Link>.
      </p>
    ),
  },
];

export default function Privacy(): ReactNode {
  const legal = useLoaderData<typeof loader>();
  return (
    <LegalDocument
      title="Privacy Policy"
      summary={
        <p>
          StreamBullets uses your profile for sign-in and connected channels for live chat and schedules. We do not
          count your clicks. Read about cookies in <a href="#cookies">Cookies and local storage</a>. You can export or
          delete your account under Your data. We do not sell your personal data.
        </p>
      }
      legal={legal}
      sections={sections(legal)}
    />
  );
}
