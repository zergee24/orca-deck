const SHELL = 'orca-deck-shell-v8'
const allowed = path => /^\/(?:|index\.html|manifest\.webmanifest|icon-(192|512)\.png|assets\/[\w-]+\.(js|css))$/.test(path)
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL)
      .then(cache => cache.addAll(['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'].map(url => new Request(url, { cache: 'no-store' }))))
      .then(() => self.skipWaiting())
  )
})
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('orca-deck-shell-') && key !== SHELL)
    .map(key => caches.delete(key)))).then(() => self.clients.claim()))
})
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  // Use only bare same-origin shell URLs, never pairing fragments or queries (even empty ones).
  if (event.request.method !== 'GET' || url.href !== self.location.origin + url.pathname || !allowed(url.pathname)) return
  event.respondWith((async () => {
    const cache = await caches.open(SHELL)
    try {
      const response = await fetch(event.request, { cache: 'no-store' })
      if (response.ok && !response.redirected) await cache.put(url.href, response.clone())
      return response
    } catch {
      return await cache.match(event.request) ?? Response.error()
    }
  })())
})
