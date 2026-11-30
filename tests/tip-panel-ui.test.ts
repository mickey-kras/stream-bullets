import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { TipPanel } from "../app/components/channels/tip-panel";
import { DEFAULT_LOCALE, LOCALES, loadCatalog, setLocaleSource, t, type Locale } from "../app/i18n";
import type { TipServiceView } from "../app/lib/tips";

// The Tips part of the Channels section, as the server renders it for each state of a connection.

function panel(tips: TipServiceView[]): string {
  const Stub = createRoutesStub([
    {
      id: "tools",
      path: "/",
      Component: () => createElement(TipPanel, { tips, providers: ["twitch"], signInProvider: "twitch" }),
    },
  ]);
  return renderToStaticMarkup(createElement(Stub, { initialEntries: ["/"], hydrationData: { loaderData: {} } }));
}

const none: TipServiceView[] = [
  { service: "kofi", available: true, connection: null },
  { service: "bmc", available: true, connection: null },
];

function card(html: string, service: string): string {
  const start: number = html.indexOf(`data-tip-service="${service}"`);
  const end: number = html.indexOf("</li>", html.indexOf("</details>", start));
  return html.slice(start, end);
}

afterEach((): void => {
  setLocaleSource((): Locale => DEFAULT_LOCALE);
});

describe("the Tips part", (): void => {
  it("has a heading and a card with Connect for each service", (): void => {
    const html: string = panel(none);
    expect(html).toMatch(/<section class="ch-tips" aria-labelledby="[^"]+" data-tips="true"><h3 id="[^"]+">Tips<\/h3>/);
    expect(card(html, "kofi")).toContain('aria-label="Connect Ko-fi"');
    expect(card(html, "bmc")).toContain('aria-label="Connect Buy Me a Coffee"');
    // No connection: no URL, no field for the secret, no New URL and no Disconnect.
    expect(html).not.toContain("data-tip-url");
    expect(html).not.toContain('type="password"');
    expect(html).not.toContain("data-tip-rotate");
    expect(html).not.toContain("data-tip-disconnect");
  });

  it("asks for the secret of a connection without one, in a password field that is never filled", (): void => {
    const html: string = panel([
      { service: "kofi", available: true, connection: { secretSaved: false, connectedAt: 1, updatedAt: 1 } },
      { service: "bmc", available: true, connection: { secretSaved: true, connectedAt: 1, updatedAt: 2 } },
    ]);
    const kofi: string = card(html, "kofi");
    expect(kofi).toContain('data-state="problem"');
    expect(kofi).toContain('<span class="sr-only">Paste the verification token of Ko-fi to finish.</span>');
    expect(kofi).toContain("data-tip-missing");
    expect(kofi).toMatch(/<label for="tip-secret-kofi">Ko-fi verification token<\/label>/);
    expect(kofi).toMatch(/<input id="tip-secret-kofi" type="password" autoComplete="off"[^>]* value=""/);
    // The URL shows only in the answer of a new URL: a loaded page has it hidden.
    expect(kofi).toContain("Your webhook URL is hidden.");
    expect(kofi).not.toContain("/hooks/tips/");
    const bmc: string = card(html, "bmc");
    expect(bmc).toContain('data-state="healthy"');
    expect(bmc).toContain("Ready. Tips from Buy Me a Coffee reach your page.");
    expect(bmc).toContain("A secret is saved and stays hidden. Paste a new secret to replace it.");
    expect(bmc).toMatch(/<input id="tip-secret-bmc" type="password"[^>]* value=""/);
    expect(bmc).toContain("donation.created");
    expect(bmc).toContain("donation.refunded");
    expect(bmc).toContain('aria-label="Make a new URL for Buy Me a Coffee"');
    expect(bmc).toContain('aria-label="Disconnect Buy Me a Coffee"');
    expect(bmc).toContain('class="danger"');
  });

  it("offers no change but Disconnect while the server cannot keep a secret", (): void => {
    const html: string = panel([
      { service: "kofi", available: false, connection: null },
      { service: "bmc", available: false, connection: { secretSaved: true, connectedAt: 1, updatedAt: 1 } },
    ]);
    expect(html).not.toContain("data-tip-connect");
    expect(html).not.toContain("data-tip-rotate");
    expect(html).not.toContain('type="password"');
    expect(card(html, "kofi")).toContain("Tips are not set up on this site yet.");
    expect(card(html, "bmc")).toContain("data-tip-disconnect");
  });

  it("has its texts in each language", async (): Promise<void> => {
    const english: string = t("tips.intro");
    for (const locale of LOCALES) {
      await loadCatalog(locale);
      setLocaleSource((): Locale => locale);
      const html: string = panel(none);
      expect(html, locale).toContain(t("tips.title"));
      expect(html, locale).toContain(t("tips.intro"));
      // Each language has its own text, with the brand names as they are.
      if (locale !== "en") expect(t("tips.intro"), locale).not.toBe(english);
      expect(t("tips.intro"), locale).toContain("Buy Me a Coffee");
    }
  });
});
