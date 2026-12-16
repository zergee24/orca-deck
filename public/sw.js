const SHELL = 'orca-deck-shell-v3'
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
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.search || !allowed(url.pathname)) return
  event.respondWith((async () => {
    const cache = await caches.open(SHELL)
    try {
      const response = await fetch(event.request, { cache: 'no-store' })
      if (response.ok && !response.redirected) await cache.put(event.request, response.clone())
      return response
    } catch {
      return await cache.match(event.request) ?? Response.error()
    }
  })())
})
