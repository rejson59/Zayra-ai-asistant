/*
 * Tryb turbo: GitHub Pages nie ustawia nagłówków COOP/COEP, więc przeglądarka
 * nie daje SharedArrayBuffer i rozpoznawanie mowy działa na jednym wątku.
 * Ten service worker dodaje nagłówki do odpowiedzi z naszego adresu,
 * co włącza izolację i pozwala użyć wszystkich rdzeni procesora.
 *
 * COEP = credentialless: zasoby z innych adresów (modele) ładują się bez
 * ciasteczek, więc nie potrzebują własnych nagłówków CORP.
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  // tylko własne zasoby — obcych (modele, CDN) nie ruszamy
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    (async () => {
      try {
        const res = await fetch(req);
        if (!res || res.status === 0 || res.type === 'opaque') return res;
        const headers = new Headers(res.headers);
        headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
        headers.set('Cross-Origin-Opener-Policy', 'same-origin');
        return new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
      } catch (e) {
        return fetch(req);
      }
    })(),
  );
});
