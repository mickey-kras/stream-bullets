import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, type Location } from "react-router";
import { authClient } from "../../auth-client";
import { t, type MessageId } from "../../i18n";
import { paths, useShell, type ShellData } from "../../lib/shell";
import { dialogHref, type AccountDialogName, type DialogState } from "../account/dialog-route";
import { OwnerNotice } from "../streamer/page-banner";
import { disableBrowserPush } from "../browser-push";
import { NotificationLink } from "../notifications";
import { Avatar } from "../ui/avatar";
import { Icon, type IconName } from "../ui/icon";
import { SignInButton } from "./sign-in-dialog";

interface MenuRow {
  to: string;
  label: MessageId;
  icon: IconName;
  current?: boolean;
  // History state marks account dialogs so closing navigates back.
  dialog?: AccountDialogName;
}

// Order: own-page tools with Admin below Streamer tools (Admin alone without an own page), account, then
// Streamers on streamer headers. Account/settings open dialogs;
// suggestions open the official board dialog.
export function accountMenuRows(
  shell: ShellData,
  location: Pick<Location, "pathname" | "search" | "hash">,
  streamerHeader: boolean,
): MenuRow[][] {
  const { pathname } = location;
  const dialog = (name: AccountDialogName, label: MessageId, icon: IconName): MenuRow => ({
    to: dialogHref(location, name),
    label,
    icon,
    dialog: name,
  });
  const groups: MenuRow[][] = [];
  const admin: MenuRow[] = shell.admin
    ? [{ to: paths.admin, label: "account.admin", icon: "admin", current: pathname.startsWith(paths.admin) }]
    : [];
  if (shell.ownStreamer)
    groups.push([
      {
        to: paths.streamer(shell.ownStreamer.handle),
        label: "account.yourPage",
        icon: "your-page",
        current: pathname === paths.streamer(shell.ownStreamer.handle),
      },
      {
        to: paths.tools,
        label: "account.tools",
        icon: "mic",
        current: pathname === paths.tools,
      },
      ...admin,
      dialog("page", "account.editPage", "pencil"),
    ]);
  else if (admin.length > 0) groups.push(admin);
  const account: MenuRow[] = [dialog("profile", "account.yourProfile", "user")];
  if (!shell.ownStreamer) account.push(dialog("host", "account.hostCommunity", "mic"));
  account.push(
    dialog("data", "account.yourData", "data"),
    dialog("language", "language.title", "globe"),
    dialog("a11y", "prefs.title", "eye"),
    { to: paths.ideas, label: "ideas.suggest", icon: "idea" },
  );
  if (streamerHeader) account.push({ to: paths.streamers, label: "nav.streamers", icon: "streamers" });
  groups.push(account);
  return groups;
}

// Avatar disclosure opens links and focuses the first. Escape, outside click, focus exit, navigation or
// avatar close it. Escape restores focus.
/** The label of the menu button: it says when the menu holds a notice. */
function menuLabel(moderated: boolean, approved: boolean): MessageId {
  if (moderated) return "account.menuForNotice";
  return approved ? "account.menuForApproved" : "account.menuFor";
}

export function AccountMenu({ streamerHeader = false }: Readonly<{ streamerHeader?: boolean }>): ReactNode {
  const shell: ShellData = useShell();
  const here = useLocation();
  const { pathname, search, hash } = here;
  // Bind menu visibility to its opening location; navigation closes it without an effect.
  const location = `${pathname}${search}${hash}`;
  const [openAt, setOpenAt] = useState<string | null>(null);
  const open: boolean = openAt === location;
  const [signingOut, setSigningOut] = useState<boolean>(false);
  const wrap = useRef<HTMLDivElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  const menuId: string = useId();

  useEffect(() => {
    const root: HTMLDivElement | null = wrap.current;
    if (!open || !root) return;
    // The panel stays mounted while hidden, so reset its scroll before focusing the first row.
    if (panel.current) panel.current.scrollTop = 0;
    const first: HTMLElement | null | undefined = panel.current?.querySelector<HTMLElement>("a, button");
    (first ?? panel.current)?.focus({ preventScroll: true });
    // The panel's top edge, so its max-height keeps it on screen (shell.css).
    const fit = (): void => {
      const menu: HTMLDivElement | null = panel.current;
      if (menu) menu.style.setProperty("--menu-top", `${Math.max(0, menu.getBoundingClientRect().top)}px`);
    };
    fit();
    const outside = (event: PointerEvent): void => {
      if (!root.contains(event.target as Node)) setOpenAt(null);
    };
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpenAt(null);
      button.current?.focus();
    };
    const leave = (event: FocusEvent): void => {
      if (event.relatedTarget && !root.contains(event.relatedTarget as Node)) setOpenAt(null);
    };
    document.addEventListener("pointerdown", outside);
    globalThis.addEventListener("resize", fit);
    root.addEventListener("keydown", onEscape);
    root.addEventListener("focusout", leave);
    return () => {
      document.removeEventListener("pointerdown", outside);
      globalThis.removeEventListener("resize", fit);
      root.removeEventListener("keydown", onEscape);
      root.removeEventListener("focusout", leave);
    };
  }, [open]);

  if (!shell.viewer) return <SignInButton providers={shell.providers} />;
  const viewer = shell.viewer;

  async function signOut(): Promise<void> {
    setSigningOut(true);
    try {
      // Push of this account stops in this browser. A failure does not keep the account signed in.
      await disableBrowserPush().catch((error: unknown): void => console.error("push_sign_out_failed", error));
      await authClient.signOut();
    } finally {
      globalThis.location.assign(paths.home);
    }
  }

  let roleLine: string = t("account.roleViewer");
  if (shell.ownStreamer) roleLine = t("account.roleStreamer", { handle: shell.ownStreamer.handle });
  if (shell.admin) roleLine = t("account.roleAdmin");
  const moderated: boolean = Boolean(shell.ownStreamer && shell.ownStreamer.status !== "active");
  const notice: boolean = moderated || shell.hostApproved;

  return (
    <>
      <NotificationLink key={viewer.id} />
      <div className="account-menu-wrap" ref={wrap}>
        <button
          ref={button}
          type="button"
          className="profile"
          aria-expanded={open}
          aria-controls={menuId}
          aria-label={t(menuLabel(moderated, shell.hostApproved), { name: viewer.name })}
          onClick={() => setOpenAt((value: string | null) => (value === location ? null : location))}
        >
          <Avatar name={viewer.name} url={viewer.avatar} preset={viewer.avatarPreset} />
          {notice && <span className="notice-dot" aria-hidden="true" />}
        </button>
        <div className="account-menu" id={menuId} ref={panel} tabIndex={-1} hidden={!open}>
          <div className="account-id">
            <Avatar name={viewer.name} url={viewer.avatar} preset={viewer.avatarPreset} />
            <div>
              <strong>{viewer.name}</strong>
              <span>{roleLine}</span>
            </div>
          </div>
          {shell.hostApproved && (
            <p className="owner-notice approved">
              <Icon name="mic" size={16} />
              <span>{t("account.hostApproved")}</span>
            </p>
          )}
          {shell.ownStreamer && (
            <OwnerNotice
              status={shell.ownStreamer.status}
              reason={shell.ownStreamer.statusReason}
              changedAt={shell.ownStreamer.statusChangedAt}
            />
          )}
          <nav aria-label={t("account.nav")}>
            <ul>
              {accountMenuRows(shell, here, streamerHeader).map((group: MenuRow[], index: number) => [
                index > 0 && (
                  <li key={`divider-${group[0].label}`} className="account-menu-divider" aria-hidden="true" />
                ),
                ...group.map((row: MenuRow) => (
                  <li key={row.label}>
                    <Link
                      to={row.to}
                      aria-current={row.current ? "page" : undefined}
                      aria-haspopup={row.dialog ? "dialog" : undefined}
                      state={
                        row.dialog
                          ? ({
                              dialogFrom: pathname,
                              languageOpener: row.dialog === "language" ? "account" : undefined,
                            } satisfies DialogState)
                          : undefined
                      }
                      preventScrollReset={Boolean(row.dialog)}
                      onClick={() => setOpenAt(null)}
                    >
                      <span className="icon-muted">
                        <Icon name={row.icon} size={18} />
                      </span>
                      {t(row.label)}
                    </Link>
                  </li>
                )),
              ])}
              <li className="account-menu-divider" aria-hidden="true" />
              <li>
                <button
                  type="button"
                  className="account-menu-signout"
                  disabled={signingOut}
                  onClick={() => {
                    void signOut();
                  }}
                >
                  <span className="icon-muted">
                    <Icon name="sign-out" size={18} />
                  </span>
                  {signingOut ? t("account.signingOut") : t("account.signOut")}
                </button>
              </li>
            </ul>
          </nav>
        </div>
      </div>
    </>
  );
}
