/**
 * Wycofany „tryb turbo”. Włączał wielowątkowy WASM, ale w paczce jest tylko
 * wariant jednowątkowy (asyncify) — silnik zawieszał się i po 90 s oddawał
 * pustkę. Zostawiamy sprzątanie, żeby nikt nie został z zepsutą stroną.
 */
const KEY = 'zayra-turbo';
const RELOAD_FLAG = 'zayra-turbo-reloaded';

/** Usuwa pozostałości po turbo: service worker, flagi, ciasteczka ustawień. */
export async function cleanupTurbo(): Promise<void> {
  try {
    localStorage.removeItem(KEY);
    sessionStorage.removeItem(RELOAD_FLAG);
  } catch {
    /* ignore */
  }
  if (!('serviceWorker' in navigator)) return;
  try {
    const regs = await navigator.serviceWorker.getRegistrations();
    const stale = regs.filter((r) =>
      [r.active, r.installing, r.waiting].some((w) => w?.scriptURL?.endsWith('coi-sw.js')),
    );
    if (!stale.length) return;
    await Promise.all(stale.map((r) => r.unregister()));
    // przeładuj raz, żeby strona wczytała się bez nagłówków izolacji
    if (!sessionStorage.getItem('zayra-turbo-cleaned')) {
      sessionStorage.setItem('zayra-turbo-cleaned', '1');
      location.reload();
    }
  } catch {
    /* ignore */
  }
}
