import { getLocale, intlLocale, t, tn, type MessageId } from "../i18n";
import { contactEmails } from "../legal";
import { notificationLabel } from "../lib/notification-kinds";
import type { NotificationItem, NotificationKind } from "../types";

// The email of the digest. Email apps support little CSS and no SVG: the layout uses tables with inline styles, and the
// pictures are PNG files of `public/email`. Each email uses the same picture addresses, so they do not show who opened
// it. An app that hides pictures still shows all the text.

const DIGEST_ROWS = 10;
const GOLD = "#edbd53";
const CREAM = "#f7edcf";
const MUTED = "#bcc8c4";
const HEADING = "font-family:Oswald,'Arial Narrow',Arial,sans-serif;";
const BODY = "font-family:Figtree,'Segoe UI',Helvetica,Arial,sans-serif;";
const TABLE = 'role="presentation" cellpadding="0" cellspacing="0" border="0"';

type DigestKind = Exclude<NotificationKind, "held">;
interface KindSpec {
  picture: string;
  label: MessageId;
  action: MessageId;
}
const KINDS: Readonly<Record<DigestKind, KindSpec>> = {
  reply: { picture: "reply", label: "digest.kind.reply", action: "digest.view.reply" },
  mention: { picture: "mention", label: "digest.kind.mention", action: "digest.view.mention" },
  topic: { picture: "topic", label: "digest.kind.topic", action: "digest.view.topic" },
  poll: { picture: "poll", label: "digest.kind.poll", action: "digest.view.poll" },
  comment: { picture: "comment", label: "digest.kind.comment", action: "digest.view.comment" },
  poll_closed: { picture: "poll-closed", label: "digest.kind.poll_closed", action: "digest.view.poll_closed" },
};
const SECTIONS: readonly (readonly [MessageId, readonly NotificationKind[]])[] = [
  ["notifications.settings.activity", ["reply", "mention"]],
  ["notifications.settings.page", ["topic", "poll", "comment", "poll_closed"]],
];

function kindSpec(kind: NotificationKind): KindSpec {
  return KINDS[kind as DigestKind];
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function oneLine(value: string): string {
  return value.replaceAll(/[\s\p{Cc}]+/gu, " ");
}

function link(href: string, text: string, style: string): string {
  return `<a href="${escapeHtml(href)}" style="${style}">${escapeHtml(text)}</a>`;
}

// Letters of these scripts stay together, as on the site.
function spacing(width: string): string {
  return ["ja", "zh-CN", "hi"].includes(getLocale()) ? "" : `letter-spacing:${width};`;
}

function eyebrow(text: string): string {
  return `<div style="${BODY}font-size:12px;line-height:16px;font-weight:700;${spacing("2px")}text-transform:uppercase;color:${GOLD}">${escapeHtml(text)}</div>`;
}

function picture(origin: string, name: string, size: number, style = ""): string {
  return `<img src="${escapeHtml(origin)}/email/${name}.png" width="${size}" height="${size}" alt="" style="display:block;border:0;${style}">`;
}

/** The text of a notification with its person or title in bold. A text without either is all bold. */
function richLabel(item: NotificationItem): string {
  const mark = (value: string | null): string | null => value && `\u0001${oneLine(value)}\u0002`;
  const plain = (value: string | null): string | null => value && oneLine(value);
  const label = notificationLabel(
    item.actor ? { ...item, actor: mark(item.actor), title: plain(item.title) } : { ...item, title: mark(item.title) },
  );
  if (!item.actor && !item.title) return `<b>${escapeHtml(label)}</b>`;
  return escapeHtml(label).replaceAll("\u0001", "<b>").replaceAll("\u0002", "</b>");
}

function row(origin: string, item: NotificationItem, last: boolean): string {
  const spec = kindSpec(item.kind);
  const style = `font-size:15px;line-height:20px;font-weight:600;color:${GOLD};text-decoration:none`;
  const action = link(origin + item.href, `${t(spec.action)}\u00A0→`, style);
  return `<tr><td style="padding:16px 20px;${last ? "" : "border-bottom:1px solid #243c40"}"><table ${TABLE} width="100%"><tr>
<td width="44" valign="top">${picture(origin, spec.picture, 44)}</td>
<td valign="top" style="padding-left:16px;${BODY}"><div style="font-size:12px;line-height:16px;${spacing("1.5px")}text-transform:uppercase;color:${MUTED}">${escapeHtml(t(spec.label))}</div>
<div style="padding-top:3px;font-size:17px;line-height:24px;color:${CREAM};word-break:break-word">${richLabel(item)}</div>
<div style="padding-top:6px">${action}</div></td>
</tr></table></td></tr>`;
}

function section(origin: string, title: MessageId, items: readonly NotificationItem[]): string {
  if (items.length === 0) return "";
  const rows = items.map((item, index): string => row(origin, item, index === items.length - 1)).join("");
  return `<tr><td class="px" style="padding:28px 32px 0">${eyebrow(t(title))}<div style="height:10px;line-height:10px;font-size:0">&nbsp;</div>
<table ${TABLE} width="100%" bgcolor="#0f2930" style="background:#0f2930;border:1px solid #2b4347;border-radius:6px">${rows}</table></td></tr>`;
}

interface Hero {
  picture: string;
  eyebrow: string;
  title: string;
  lead: string;
  href: string;
  action: string;
}

// The title of an email with one notification. The title of the entry goes under it, because it can be long.
function singleTitle(item: NotificationItem): string {
  if (item.kind === "comment") return tn("digest.comments", item.count);
  if (item.kind === "poll_closed") return t("digest.pollClosed");
  return notificationLabel({ ...item, actor: item.actor && oneLine(item.actor), title: null });
}

function singleHero(origin: string, item: NotificationItem): Hero {
  const spec = kindSpec(item.kind);
  return {
    picture: picture(origin, spec.picture, 64, "margin:0 auto 18px"),
    eyebrow: t(spec.label),
    title: singleTitle(item),
    lead: [...(item.title ? [oneLine(item.title)] : []), `@${item.handle}`].join(" · "),
    href: `${origin}${item.href}`,
    action: t(spec.action),
  };
}

function heroRow(hero: Hero): string {
  const style = `display:inline-block;padding:14px 30px;${BODY}font-size:16px;line-height:20px;font-weight:700;color:#0b2228;text-decoration:none`;
  return `<tr><td align="center" class="px" style="padding:36px 32px 8px">${hero.picture}${eyebrow(hero.eyebrow)}
<h1 class="h1" style="${HEADING}margin:0;padding-top:10px;font-size:40px;line-height:46px;font-weight:600;text-transform:uppercase;color:${GOLD};word-break:break-word">${escapeHtml(hero.title)}</h1>
<div style="${BODY}padding:10px 0 24px;font-size:17px;line-height:25px;color:${CREAM};word-break:break-word">${escapeHtml(hero.lead)}</div>
<table ${TABLE} align="center"><tr><td bgcolor="${GOLD}" style="border-radius:4px;background:linear-gradient(110deg,#f3ca68,#e8b44b);mso-padding-alt:14px 30px">${link(hero.href, hero.action, style)}</td></tr></table></td></tr>`;
}

interface Links {
  inbox: string;
  settings: string;
  stop: string;
}

function footer(origin: string, links: Links, note: string): string {
  const strong = `color:${CREAM};text-decoration:underline`;
  const quiet = `color:${MUTED};text-decoration:underline`;
  const gap = " &nbsp;&middot;&nbsp; ";
  const legal = [
    link(`${origin}/privacy`, t("legal.privacy"), quiet),
    link(`${origin}/terms`, t("legal.terms"), quiet),
    link(`mailto:${contactEmails.support}`, t("footer.contact"), quiet),
  ].join(gap);
  return `<tr><td class="px" style="padding:36px 32px 0"><div style="border-top:1px solid #1c3438;font-size:0;line-height:0">&nbsp;</div></td></tr>
<tr><td align="center" class="px" style="padding:20px 32px 32px;${BODY}font-size:14px;line-height:22px;color:${MUTED}">${escapeHtml(t("digest.reason"))}<br>${escapeHtml(note)}
<div style="padding-top:14px">${link(links.settings, t("digest.settings"), strong)}${gap}${link(links.stop, t("digest.stop"), strong)}</div>
<div style="padding-top:14px;font-size:13px">${legal}</div></td></tr>`;
}

function moreRow(inbox: string, more: string): string {
  const style = `${BODY}font-size:15px;line-height:20px;font-weight:600;color:${GOLD};text-decoration:underline`;
  return `<tr><td align="center" class="px" style="padding:20px 32px 0">${link(inbox, more, style)}</td></tr>`;
}

export interface DigestAddress {
  origin: string;
  to: string;
  token: string;
  daily: boolean;
}

/** The email in the current language. It names the content of others only as the inbox does: a title and a name. */
export function digestMessage(
  { origin, to, token, daily }: DigestAddress,
  items: readonly NotificationItem[],
): EmailMessageBuilder {
  const shown = items.slice(0, DIGEST_ROWS);
  const more = items.length > shown.length ? t("digest.more", { count: items.length - shown.length }) : null;
  const inbox = `${origin}/notifications`;
  const links: Links = { inbox, settings: `${inbox}?view=settings`, stop: `${origin}/unsubscribe/${token}` };
  const total = items.reduce((sum: number, item: NotificationItem): number => sum + item.count, 0);
  const note = t(daily ? "digest.dailyNote" : "digest.weeklyNote");
  const labels = shown.map((item): string => oneLine(notificationLabel(item)));
  const single = items.length === 1;
  const hero: Hero = single
    ? singleHero(origin, items[0])
    : {
        picture: "",
        eyebrow: t(daily ? "digest.daily" : "digest.weekly"),
        title: tn("digest.title", total),
        lead: t("digest.lead"),
        href: inbox,
        action: t("digest.open"),
      };
  const sections = single
    ? ""
    : SECTIONS.map(([title, kinds]): string =>
        section(
          origin,
          title,
          shown.filter((item): boolean => kinds.includes(item.kind)),
        ),
      ).join("");
  const text: string[] = [
    t("digest.lead"),
    ...shown.map((item, index): string => `- ${labels[index]}\n  ${origin}${item.href}`),
    ...(more ? [more] : []),
    `${t("digest.open")}: ${inbox}`,
    `${t("digest.reason")}\n${note}`,
    `${t("digest.settings")}: ${links.settings}\n${t("digest.stop")}: ${links.stop}`,
  ];
  const html = `<!doctype html><html lang="${intlLocale()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark">
<style>@media (max-width:480px){.px{padding-left:16px!important;padding-right:16px!important}.h1{font-size:32px!important;line-height:38px!important}}</style></head>
<body style="margin:0;padding:0;background:#07181c"><div style="display:none;max-height:0;overflow:hidden">${escapeHtml(labels.slice(0, 3).join(" · "))}</div>
<table ${TABLE} width="100%" bgcolor="#07181c" style="background:#07181c"><tr><td align="center" style="padding:24px 0">
<table ${TABLE} width="600" bgcolor="#0a2025" style="width:100%;max-width:600px;background:#0a2025">
<tr><td height="4" bgcolor="${GOLD}" style="height:4px;line-height:4px;font-size:0">&nbsp;</td></tr>
<tr><td align="center" style="padding:28px 24px 24px;border-bottom:1px solid #1c3438"><a href="${escapeHtml(origin)}" style="${HEADING}font-size:26px;color:${CREAM};text-decoration:none"><img src="${escapeHtml(origin)}/email/logo.png" width="218" height="60" alt="StreamBullets" style="display:block;border:0"></a></td></tr>
${heroRow(hero)}
${sections}
${more ? moreRow(inbox, more) : ""}
${footer(origin, links, note)}
</table></td></tr></table></body></html>`;
  return {
    from: { email: contactEmails.notifications, name: "StreamBullets" },
    to,
    replyTo: contactEmails.support,
    subject: tn("digest.subject", total),
    text: text.join("\n\n"),
    html,
    // One-click unsubscribe of the mail provider (RFC 8058): it sends a POST to the link.
    headers: { "List-Unsubscribe": `<${links.stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}
