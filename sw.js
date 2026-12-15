const CACHE_NAME = 'swarg-cache-v7.1';

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// Network-First Strategy: always load fresh files from Render after deploy
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = event.request.url;
  if (url.includes('/api/') || url.includes('socket.io')) return;

  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
          const clone = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
        }
        return networkResponse;
      })
      .catch(() => caches.match(event.request))
  );
});

// True Background Web Push (works even when Chrome is minimized or closed!)
self.addEventListener('push', (event) => {
  let data = { title: 'Swarg Social', body: 'You have a new notification', url: '/', tag: 'swarg-push' };
  try {
    if (event.data) {
      const parsed = event.data.json();
      data = { ...data, ...parsed };
    }
  } catch (e) {
    if (event.data) data.body = event.data.text();
  }

  const isCall = !!(data.isCall || data.requireInteraction || (data.tag && data.tag.startsWith('swarg-call-')));
  const options = {
    body: data.body || 'New activity on Swarg Social',
    icon: data.icon || '/icons/icon-192.png',
    badge: '/icons/badge-72.png',
    vibrate: isCall ? [600, 200, 600, 200, 600, 200, 600] : [200, 100, 200],
    tag: data.tag || 'swarg-push',
    renotify: isCall || !!data.renotify,
    requireInteraction: isCall,
    actions: isCall ? [
      { action: 'answer', title: '✅ Answer' },
      { action: 'decline', title: '❌ Decline' }
    ] : [],
    data: { url: data.url || '/', isCall }
  };

  event.waitUntil(
    self.registration.showNotification(data.title || 'Swarg Social', options)
  );
});

// Tap notification -> focus existing window (and trigger pending call check) or open Swarg Social
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  if (event.action === 'decline') return;
  const notifData = event.notification.data || {};
  const targetUrl = notifData.url || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          if (notifData.isCall || targetUrl.includes('incoming_call=')) {
            client.postMessage({ type: 'SWARG_OPEN_CALL', url: targetUrl });
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
