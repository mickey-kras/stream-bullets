import { startTransition, StrictMode } from "react";
import { hydrateRoot } from "react-dom/client";
import { HydratedRouter } from "react-router/dom";
import { getLocale, loadCatalog } from "./i18n";
import { reloadForNewBuild } from "./lib/stale-build";

// A code file of an older build failed to load: the site was deployed while the tab was open.
globalThis.addEventListener("vite:preloadError", (event: Event): void => {
  if (reloadForNewBuild()) event.preventDefault();
});

// Load the server-rendered locale before hydration. Language changes reload the page.
try {
  await loadCatalog(getLocale());
} finally {
  startTransition(() => {
    hydrateRoot(
      document,
      <StrictMode>
        <HydratedRouter />
      </StrictMode>,
    );
  });
}
