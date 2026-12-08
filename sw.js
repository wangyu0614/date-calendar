self.addEventListener("push", event => {
  let message;
  try { message = event.data?.json(); } catch {}
  event.waitUntil(self.registration.showNotification(message?.title || "Our Memories", {
    body: message?.body || "새 캘린더 기록이 있어요.",
    tag: message?.title === "지금 통화할래?" ? "call-request" :
      ["오늘 어땠어?", "오늘의 한마디"].includes(message?.title) ? "daily-message" : "calendar-record",
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const scope = self.registration.scope;
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = windows.find(client => client.url.startsWith(scope));
    if (existing) await existing.focus();
    else await self.clients.openWindow(scope);
  })());
});