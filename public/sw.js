// Shows the browser push notifications of StreamBullets (app/server/push.server.ts) and opens their page on a click.
// The worker keeps no cache and handles no request.

self.addEventListener("push", (event) => {
  const message = event.data?.json();
  if (typeof message?.title !== "string") return;
  event.waitUntil(
    self.registration.showNotification(message.title, {
      body: typeof message.body === "string" ? message.body : "",
      icon: "/icon-192.png",
      tag: typeof message.tag === "string" ? message.tag : undefined,
      data: { url: typeof message.url === "string" ? message.url : "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  // Only a page of this site: a path such as `/\host` can name another host.
  const url = new URL(event.notification.data?.url ?? "/", self.location.origin);
  event.waitUntil(self.clients.openWindow(url.origin === self.location.origin ? url.href : "/"));
});
