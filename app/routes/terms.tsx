import { canonicalMeta } from "../lib/seo";
import type { ReactNode } from "react";
import { Link, useLoaderData, type LoaderFunctionArgs, type MetaArgs } from "react-router";
import { LegalDocument, type LegalSection } from "../components/common";
import { contactEmails, legal, legalPlaceholdersRemain, type LegalDetails } from "../legal";
import { paths } from "../lib/shell";
import { legalLoader } from "../server/legal.server";
import { signupPolicy } from "../signup-policy";

// The date on the page is the terms version that sign-up records, as on the privacy page.
export function loader(args: LoaderFunctionArgs): LegalDetails {
  const details: LegalDetails = legalLoader(args);
  return {
    ...details,
    policyEffectiveDate: legalPlaceholdersRemain(details) ? details.policyEffectiveDate : signupPolicy.termsVersion,
  };
}

export function meta({ matches }: MetaArgs) {
  return [
    ...canonicalMeta(matches, "/terms"),
    { title: "Terms of Service · StreamBullets" },
    { name: "description", content: "The rules for using StreamBullets, posting content, and reporting problems." },
  ];
}

const mail: ReactNode = <a href={`mailto:${legal.contactEmail}`}>{legal.contactEmail}</a>;

const sections = (legal: LegalDetails): readonly LegalSection[] => [
  {
    id: "about",
    title: "About these terms",
    body: (
      <p>
        These terms are an agreement between you and {legal.operatorName}, an individual based in{" "}
        {legal.operatorCountry} who runs StreamBullets (“we”, “us”). By using StreamBullets you agree to them. Our{" "}
        <Link to="/privacy">Privacy Policy</Link> explains how we handle personal data.
      </p>
    ),
  },
  {
    id: "eligibility",
    title: "Who can use StreamBullets",
    body: (
      <p>
        You must be {legal.minimumAge} or older to create an account. You can read public pages without an account. If
        we learn that an account belongs to someone under {legal.minimumAge}, we delete it.
      </p>
    ),
  },
  {
    id: "accounts",
    title: "Your account",
    body: (
      <ul>
        <li>
          You sign in with Google, Twitch, TikTok, or Instagram (creator and business accounts). Your first sign-in
          creates your account, so there is no separate registration.
        </li>
        <li>Keep your sign-in account secure. You are responsible for what happens in your StreamBullets account.</li>
        <li>
          Accounts made with TikTok or Instagram have no email address. We cannot email you about them, and they cannot
          be administrator accounts.
        </li>
        <li>Use a display name that follows these terms and does not pretend to be someone else.</li>
        <li>One person, one account. Do not sell, share, or transfer accounts.</li>
      </ul>
    ),
  },
  {
    id: "streamers",
    title: "Streamer profiles",
    body: (
      <>
        <p>
          Streamer profiles are invite-only. You can ask to host from Host a community in the account menu.
          Administrators decide whether to approve or reject an application, and do not have to give a reason.
          Administrators can also create, change, or remove a streamer profile, or remove streamer access, for example
          if a profile breaks these terms or pretends to be someone else. A streamer controls the polls on their page
          and can remove content posted there.
        </p>
        <p>
          Administrators can <strong>freeze</strong> a streamer page: it stays public but nobody can post, vote, or
          change it. They can also <strong>suspend</strong> a page: it is hidden from everyone except its owner and
          administrators, and nothing is deleted. The owner sees a notice on the page with the reason. If email notices
          are turned on, the owner also gets an email. Either step can be reversed. To appeal, write to {mail}.
        </p>
      </>
    ),
  },
  {
    id: "content-rules",
    title: "Content rules",
    body: (
      <>
        <p>You are responsible for what you post. Do not post or do anything that:</p>
        <ul>
          <li>is illegal, or promotes or helps illegal activity;</li>
          <li>harasses, threatens, bullies, or encourages harm against anyone;</li>
          <li>is hateful toward people based on protected characteristics;</li>
          <li>is sexually explicit, or sexualizes minors in any way;</li>
          <li>shares someone else’s private information without permission;</li>
          <li>infringes copyright, trademark, or other rights;</li>
          <li>is spam, scams, malware, or misleading impersonation;</li>
          <li>manipulates votes, polls, or Mash Battle taps, for example with several accounts or automation;</li>
          <li>attacks, overloads, scrapes at scale, or tries to get around the security of the service.</li>
        </ul>
        <p>
          A streamer can block an account on their own page. A blocked account can still read the page, but cannot post
          topics or polls, comment, vote, react, or report spam there. The streamer can also hide the posts of a blocked
          account on that page. Do not use another account to get around a block. A streamer cannot block an
          administrator.
        </p>
      </>
    ),
  },
  {
    id: "your-content",
    title: "Your content and our license",
    body: (
      <p>
        You keep ownership of what you post and upload. You give us a worldwide, non-exclusive, royalty-free license to
        host, store, copy, and display it, only to run StreamBullets and show it on the service, including on streamer
        pages and overlays. The license ends when the content is deleted, except for copies kept for a short time in
        backups. You confirm that you have the rights to post what you post.
      </p>
    ),
  },
  {
    id: "support-links",
    title: "Support links",
    body: (
      <p>
        Streamers can add up to four links to tip, donation, or membership pages on providers such as Ko-fi, Patreon, or
        Twitch. These are links only: StreamBullets never handles money and is not part of any payment. The provider’s
        own terms apply to what you do there. Each link must stay on its provider’s own domain. We may remove links that
        break these terms.
      </p>
    ),
  },
  {
    id: "tips",
    title: "Tips through a tip service",
    body: (
      <p>
        A streamer can connect their own Ko-fi or Buy Me a Coffee account. A tip that a supporter sends there then shows
        in the streamer’s Streamer tools and alerts. StreamBullets processes no payments, holds no money, and takes no
        fee. The tip service is the payment processor, and its own terms apply to the payment, refunds, fees, and
        payouts. The streamer is responsible for their account with the tip service. We may remove a connection that
        breaks these terms.
      </p>
    ),
  },
  {
    id: "channel-connections",
    title: "Channel connections",
    body: (
      <p>
        Streamers can connect their own Twitch, YouTube, or Kick channel to show its chat on their overlay. Our YouTube
        channel connection uses YouTube API Services. By connecting a YouTube channel you agree to be bound by the{" "}
        <a href="https://www.youtube.com/t/terms">YouTube Terms of Service</a>. Each platform’s own terms also apply to
        the channel. A streamer can turn on the chatbot for a connected channel. It then posts answers to chat commands,
        and the replies and timer messages that the streamer writes, in that chat as the streamer’s own account. The
        streamer is responsible for these posts as for their own messages, and can turn the chatbot off at any time. A
        streamer can also turn on moderation in Live chat and its automatic filters. A delete, a timeout or a ban, also
        one of a filter, then acts as the streamer’s own account on the platform, and the streamer is responsible for it
        as for their own moderation. A streamer can also turn on the AI check of live chat. It keeps flagged messages
        off the overlay and, if the streamer chooses, deletes them and times out their senders. It never bans. The AI
        can make mistakes, and it cannot stop a message in the platform’s own chat. The streamer reviews its flags and
        stays responsible for the moderation of their chat.
      </p>
    ),
  },
  {
    id: "ai-agents",
    title: "Automated agents and AI",
    body: (
      <>
        <p>
          AI agents and other automated tools may read public pages if they respect robots.txt and our rate limits. They
          may not create accounts, post, comment, vote, suggest topics, tap in a Mash Battle, or send reports. There are
          two exceptions. An agent may send one vote a day to the counter on the{" "}
          <Link to={paths.ai}>For AI agents</Link> page. And you can connect Claude, ChatGPT or Codex to your own
          account, as this section describes. These rules may change as we add ways for declared AI agents to take part.
        </p>
        <p>
          A connected assistant acts for you only with the permissions that you select on the consent page, and only
          when you ask it in a conversation. It cannot vote or tap for you. You can disconnect it at any time in Your
          profile. The terms of Anthropic or OpenAI, or of your workspace, apply to your use of their assistant. We do
          not control the assistant, and we are not responsible for its answers or for its availability. We may limit or
          end an assistant connection that breaks these terms or harms the service.
        </p>
        <p>
          Everything the assistant publishes or changes is yours. You are responsible for it as for your own posts and
          changes, and these terms apply to it. Before you approve an action:
        </p>
        <ul>
          <li>Read its text and its preview.</li>
          <li>
            Remember that it can make mistakes. It can misread what viewers wrote, and a viewer can write text that
            tries to give it instructions.
          </li>
          <li>Remember that a closed poll cannot open again.</li>
        </ul>
      </>
    ),
  },
  {
    id: "reporting",
    title: "Reporting content and moderation",
    body: (
      <>
        <p>
          If you see content that is illegal or breaks these terms, use the <strong>Report</strong> button on the topic,
          poll, or comment. You can also email {mail}. Please include:
        </p>
        <ul>
          <li>a link to the content, or the streamer page and a description of where it is;</li>
          <li>why you think it is illegal or breaks these terms;</li>
          <li>your name and email, unless you report suspected child sexual abuse material;</li>
          <li>a statement that you believe the report is accurate and complete.</li>
        </ul>
        <p>What happens next:</p>
        <ul>
          <li>An administrator reviews the report in the admin area, without delay and without bias.</li>
          <li>
            We may remove the content, limit it, block its author on that streamer page, restrict the account, freeze or
            suspend a streamer page, remove streamer access, or close the account. We may also do nothing if the content
            is allowed.
          </li>
          <li>
            A restricted account can still sign in and read, but cannot post, comment, vote, react, or report spam on
            any page. A restriction does not change the streamer page of that account. We can lift a block or a
            restriction later.
          </li>
          <li>
            A blocked or restricted account can still report illegal content with the <strong>Report</strong> button.
          </li>
          <li>If you gave an email, we tell you our decision.</li>
          <li>
            If we act against your content or account, we tell you what we did and why, unless the law stops us or it
            would help an abuser. You can reply to {mail} to contest the decision, and we will look at it again.
          </li>
          <li>We may ignore people who send many clearly unfounded reports.</li>
          <li>We report threats to life or safety to the authorities when the law requires it.</li>
        </ul>
        <p>
          AI review of posts: an automated safety check reads each new topic, poll, Mash Battle, comment and comment
          edit on a streamer page that is not by the page owner. If it flags the post, the post waits for the streamer:
          only you and the streamer can see it, marked as awaiting review. The streamer can approve it, remove it, or
          block you on that page. The check never removes a post, blocks or bans on its own, and it can make mistakes. A
          held post that nobody approves is deleted after 90 days. You can delete your own held post at any time. On our
          official Ideas board, our administrators review held posts.
        </p>
        <p>
          Single point of contact: {mail} is our point of contact for users and for authorities in the EU and elsewhere,
          including under the EU Digital Services Act. We accept messages in English.
        </p>
      </>
    ),
  },
  {
    id: "termination",
    title: "Ending your use",
    body: (
      <>
        <p>
          You can stop using StreamBullets at any time. To delete your account and everything linked to it, use{" "}
          <strong>account menu → Your data → Delete my account</strong>. You can download your data first.
        </p>
        <p>
          We can suspend or close your account, or remove content, if you break these terms, if the law requires it, or
          to protect users or the service. Where it is reasonable, we tell you first. We may also change or shut down
          the service. If we shut it down, we will give notice so you can download your data.
        </p>
      </>
    ),
  },
  {
    id: "disclaimers",
    title: "Disclaimers",
    body: (
      <p>
        StreamBullets is a free service provided “as is” and “as available”. We do not promise that it will always work,
        be error-free, or keep any particular feature. Content comes from users, and we do not check it before it
        appears. Poll results and opinions on the service are not advice.
      </p>
    ),
  },
  {
    id: "liability",
    title: "Limitation of liability",
    body: (
      <p>
        To the extent the law allows, we are not liable for indirect or consequential losses, lost profits, lost data,
        or content posted by others. Our total liability to you for any claim is limited to 50 euros or the amount you
        paid us in the last 12 months, whichever is greater. Nothing in these terms limits liability for death or
        personal injury caused by negligence, for fraud, or any other liability that the law does not allow us to limit.
        Nothing here takes away your rights as a consumer.
      </p>
    ),
  },
  {
    id: "law",
    title: "Governing law",
    body: (
      <p>
        These terms are governed by the laws of {legal.operatorCountry}. If you are a consumer, you also keep the
        protection of the mandatory laws of the country where you live, and you can bring a claim in your local courts.
      </p>
    ),
  },
  {
    id: "changes",
    title: "Changes to these terms",
    body: (
      <p>
        We may update these terms. We will change the effective date at the top, and for important changes we will show
        a notice on the site before they take effect. If you keep using StreamBullets after a change takes effect, the
        new terms apply. If you do not agree, you can delete your account.
      </p>
    ),
  },
  {
    id: "contact",
    title: "Contact",
    body: (
      <p>
        Email {mail} with questions about these terms, reports, or appeals. For general questions, write to{" "}
        <a href={`mailto:${contactEmails.support}`}>{contactEmails.support}</a>.
      </p>
    ),
  },
];

export default function Terms(): ReactNode {
  const legal = useLoaderData<typeof loader>();
  return (
    <LegalDocument
      title="Terms of Service"
      summary={
        <p>
          The short version: be {legal.minimumAge} or older, post only what you have the right to post, treat people
          with respect, and report anything that breaks the rules.
        </p>
      }
      legal={legal}
      sections={sections(legal)}
    />
  );
}
