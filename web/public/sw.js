// aside-pocket service worker: push notifications only.
// No fetch handler and no caching: API data always comes from the network.

const FALLBACK_TITLE = 'aside-pocket';
const ALLOWED_PATH = /^\/(s\/[^/]+|settings)?$/;

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = (event.data && event.data.json()) || {};
  } catch {
    payload = {};
  }
  const title = typeof payload.title === 'string' && payload.title ? payload.title : FALLBACK_TITLE;
  const options = {
    body: typeof payload.body === 'string' ? payload.body : undefined,
    tag: typeof payload.tag === 'string' && payload.tag ? payload.tag : undefined,
    icon: '/icons/icon-192.png',
    data: { url: safeUrl(payload.url).href }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = safeUrl(event.notification.data && event.notification.data.url);
  event.waitUntil(openTarget(target));
});

async function openTarget(target) {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of windows) {
    if (new URL(client.url).origin !== target.origin) continue;
    // Focus first: it must happen while the click still counts as a user gesture.
    const focused = await client.focus().catch(() => null);
    let navigated = null;
    try {
      navigated = 'navigate' in client ? await client.navigate(target.href) : null;
    } catch {
      navigated = null;
    }
    if (navigated || focused) return;
  }
  await self.clients.openWindow(target.href);
}

// Only same-origin app paths: /, /s/:id, /settings. Anything else opens the home screen.
function safeUrl(value) {
  try {
    if (typeof value === 'string' && value) {
      const url = new URL(value, self.location.origin);
      if (url.origin === self.location.origin && ALLOWED_PATH.test(url.pathname)) {
        return new URL(url.pathname, self.location.origin);
      }
    }
  } catch {
    // Fall through to home.
  }
  return new URL('/', self.location.origin);
}
