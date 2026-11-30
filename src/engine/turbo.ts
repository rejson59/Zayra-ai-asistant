/**
 * Tryb turbo = izolacja strony (COOP/COEP przez service worker), która pozwala
 * uruchomić rozpoznawanie mowy na wszystkich rdzeniach zamiast na jednym.
 * Włączany świadomie, bo wymaga jednego przeładowania.
 */
const KEY = 'zayra-turbo';
const RELOAD_FLAG = 'zayra-turbo-reloaded';

export const turboWanted = (): boolean => localStorage.getItem(KEY) === '1';
export const turboActive = (): boolean =>
  typeof self !== 'undefined' && (self as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;

const swUrl = () => `${import.meta.env.BASE_URL}coi-sw.js`;

async function register(): Promise<boolean> {
  if (!('serviceWorker' in navigator)) return false;
  try {
    await navigator.serviceWorker.register(swUrl(), { scope: import.meta.env.BASE_URL });
    await navigator.serviceWorker.ready;
    return true;
  } catch {
    return false;
  }
}

/** Przy starcie: jeśli turbo było włączone, upewnij się, że worker działa. */
export async function initTurbo(): Promise<void> {
  if (!turboWanted() || turboActive()) return;
  const ok = await register();
  if (!ok) return;
  // po rejestracji strona musi się wczytać raz jeszcze, żeby dostać nagłówki
  if (!sessionStorage.getItem(RELOAD_FLAG)) {
    sessionStorage.setItem(RELOAD_FLAG, '1');
    location.reload();
  }
}

export async function enableTurbo(): Promise<void> {
  localStorage.setItem(KEY, '1');
  sessionStorage.removeItem(RELOAD_FLAG);
  const ok = await register();
  if (ok && !turboActive()) {
    sessionStorage.setItem(RELOAD_FLAG, '1');
    location.reload();
  }
}

export async function disableTurbo(): Promise<void> {
  localStorage.setItem(KEY, '0');
  sessionStorage.removeItem(RELOAD_FLAG);
  try {
    const regs = await navigator.serviceWorker.getRegistrations();
    await Promise.all(regs.map((r) => r.unregister()));
  } catch {
    /* ignore */
  }
  location.reload();
}

/** Ile wątków wolno użyć WASM. */
export const wasmThreads = (): number =>
  turboActive() ? Math.max(1, Math.min(4, navigator.hardwareConcurrency || 2)) : 1;
