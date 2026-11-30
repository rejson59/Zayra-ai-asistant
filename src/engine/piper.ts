import { predict, download, type VoiceId, type ProgressCallback } from '@diffusionstudio/vits-web';

export interface PlVoice {
  id: VoiceId;
  name: string;
}

/** Gotowe polskie głosy Piper (pobierane raz, cache OPFS, potem offline). */
export const PL_VOICES: PlVoice[] = [
  { id: 'pl_PL-gosia-medium', name: 'Gosia · żeński' },
  { id: 'pl_PL-darkman-medium', name: 'Darkman · męski' },
  { id: 'pl_PL-mc_speech-medium', name: 'McSpeech · męski' },
];

/** Adresy głosu działają i na dev (/), i na GitHub Pages (/<repo>/). */
const VOICE_ONNX_URL = `${import.meta.env.BASE_URL}voice/zayra.onnx`;
const VOICE_CFG_URL = `${import.meta.env.BASE_URL}voice/zayra.onnx.json`;

/** Dedykowany slot na własny głos — pliki trafiają do OPFS pod tą nazwą. */
export const CUSTOM_SLOT: VoiceId = 'pl_PL-mls_6892-low';
const CUSTOM_ONNX = 'pl_PL-mls_6892-low.onnx';
const CUSTOM_CFG = `${CUSTOM_ONNX}.json`;

async function piperDir(create = true): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('piper', { create });
}

async function writeFile(dir: FileSystemDirectoryHandle, name: string, blob: Blob) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(blob);
  await w.close();
}

async function exists(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

/** Prefetch gotowego głosu (z postępem). */
export function ensureBuiltin(id: VoiceId, onProgress?: ProgressCallback): Promise<void> {
  return download(id, onProgress);
}

/** Synteza do WAV (Blob). Gdy głos Zayry zniknął z pamięci — odtwarza się sam. */
export async function synthesize(
  text: string,
  voiceId: VoiceId,
  onProgress?: ProgressCallback,
): Promise<Blob> {
  if (voiceId === CUSTOM_SLOT && !(await hasCustomVoice())) {
    const ok = await ensureCustomVoice();
    if (!ok) throw new Error('Głos Zayry jest niedostępny w tej karcie — używam zapasowego.');
  }
  return predict({ text, voiceId }, onProgress);
}

/** Wgrywa własny model Piper (ONNX + config) do slotu custom. */
export async function installCustomVoice(onnx: Blob, config: Blob): Promise<void> {
  const dir = await piperDir();
  await writeFile(dir, CUSTOM_ONNX, onnx);
  await writeFile(dir, CUSTOM_CFG, config);
}

/** Głos jest gotowy tylko gdy OBA pliki są kompletne (łapie urwane zapisy). */
export async function hasCustomVoice(): Promise<boolean> {
  try {
    const dir = await piperDir(false);
    const fh = await dir.getFileHandle(CUSTOM_ONNX);
    const f = await fh.getFile();
    return f.size > 1_000_000 && (await exists(dir, CUSTOM_CFG));
  } catch {
    return false;
  }
}

/** Czy przeglądarka w ogóle pozwala zapisać głos (OPFS bywa blokowany w iframe). */
export async function opfsAvailable(): Promise<boolean> {
  try {
    const dir = await piperDir(true);
    const probe = '.probe';
    await writeFile(dir, probe, new Blob(['ok']));
    await dir.removeEntry(probe);
    return true;
  } catch {
    return false;
  }
}

let lastVoiceError: string | null = null;
export const voiceError = () => lastVoiceError;

const readyListeners = new Set<(ready: boolean) => void>();
/** Powiadamia UI, gdy własny głos stanie się gotowy (np. w tle przy starcie). */
export const onCustomVoiceReady = (fn: (ready: boolean) => void) => {
  readyListeners.add(fn);
  return () => void readyListeners.delete(fn);
};
const emitReady = (ready: boolean) => readyListeners.forEach((f) => f(ready));

let installing: Promise<boolean> | null = null;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Pobiera duży plik w kawałkach (HTTP Range) z ponawianiem.
 * 63 MB jednym strzałem łatwo się zrywa — kawałki pozwalają dokończyć pobieranie.
 */
async function fetchBig(url: string, onProgress?: (p: number) => void): Promise<Blob> {
  const CHUNK = 8 * 1024 * 1024;
  let total = 0;
  let ranges = false;
  const head = await fetch(url, { method: 'HEAD' });
  if (!head.ok) throw new Error('missing');
  total = Number(head.headers.get('Content-Length') ?? 0);
  ranges = (head.headers.get('Accept-Ranges') ?? '').toLowerCase().includes('bytes');

  if (!ranges || !total) {
    // serwer nie wspiera zakresów — pobierz całość, ale z postępem
    const res = await fetch(url);
    if (!res.ok) throw new Error('missing');
    if (!res.body) return res.blob();
    const reader = res.body.getReader();
    const parts: BlobPart[] = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value as BlobPart);
      loaded += value.length;
      onProgress?.(total ? Math.min(0.9, (loaded / total) * 0.9) : 0.3);
    }
    return new Blob(parts);
  }

  const parts: Blob[] = [];
  for (let start = 0; start < total; start += CHUNK) {
    const end = Math.min(start + CHUNK, total) - 1;
    let piece: Blob | null = null;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 4 && !piece; attempt++) {
      try {
        const r = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
        if (r.status === 200) {
          // serwer zignorował Range — oddał całość
          const whole = await r.blob();
          onProgress?.(0.9);
          return whole;
        }
        if (r.status !== 206) throw new Error('http ' + r.status);
        const b = await r.blob();
        if (b.size !== end - start + 1) throw new Error('short');
        piece = b;
      } catch (e) {
        lastErr = e;
        await wait(500 * (attempt + 1));
      }
    }
    if (!piece) throw lastErr instanceof Error ? lastErr : new Error('network');
    parts.push(piece);
    onProgress?.(Math.min(0.9, ((end + 1) / total) * 0.9));
  }
  return new Blob(parts);
}

/**
 * Instaluje głos Zayry z repo (/voice/zayra.onnx) — bez żadnego wgrywania ręcznego.
 * Idempotentny, z postępem i weryfikacją zapisu. Sam się ponawia po wyczyszczeniu pamięci.
 */
export function ensureCustomVoice(onProgress?: (p: number) => void): Promise<boolean> {
  if (installing) return installing;
  installing = (async () => {
    lastVoiceError = null;
    try {
      if (await hasCustomVoice()) {
        onProgress?.(1);
        emitReady(true);
        return true;
      }
      if (!(await opfsAvailable())) {
        lastVoiceError = 'no-opfs';
        return false;
      }
      // poproś o trwałą pamięć — przeglądarka nie wyrzuci głosu przy sprzątaniu
      try {
        await navigator.storage?.persist?.();
      } catch {
        /* nie wszystkie przeglądarki pozwalają */
      }
      onProgress?.(0);
      const blob = await fetchBig(VOICE_ONNX_URL, onProgress);
      if (blob.size < 1_000_000) {
        lastVoiceError = 'missing';
        return false;
      }
      const cfgRes = await fetch(VOICE_CFG_URL);
      if (!cfgRes.ok) {
        lastVoiceError = 'missing';
        return false;
      }
      const cfg = await cfgRes.blob();
      onProgress?.(0.94);
      await installCustomVoice(blob, cfg);
      if (!(await hasCustomVoice())) {
        lastVoiceError = 'quota';
        return false;
      }
      onProgress?.(1);
      emitReady(true);
      return true;
    } catch (e) {
      const msg = e instanceof Error ? `${e.name} ${e.message}` : '';
      lastVoiceError = /quota/i.test(msg)
        ? 'quota'
        : /missing|404/i.test(msg)
          ? 'missing'
          : 'network';
      return false;
    } finally {
      installing = null;
    }
  })();
  return installing;
}

/** Czy głos Zayry jest dostępny do pobrania z serwera (tanio, bez ściągania 63 MB). */
export async function publishedVoiceAvailable(): Promise<boolean> {
  try {
    const r = await fetch(VOICE_ONNX_URL, { method: 'HEAD' });
    return r.ok;
  } catch {
    return false;
  }
}

export async function removeCustomVoice(): Promise<void> {
  try {
    const dir = await piperDir(false);
    await dir.removeEntry(CUSTOM_ONNX);
    await dir.removeEntry(CUSTOM_CFG);
  } catch {
    /* nic nie było */
  }
}

export const isCustom = (id: VoiceId) => id === CUSTOM_SLOT;

/* ------------------------------------------------------------------ */
/* Przyspieszenie: cache sesji ONNX.                                   */
/* vits-web tworzy nową sesję (63 MB) przy KAŻDYM predict() — to       */
/* sekundy na słabym CPU. Podmieniamy InferenceSession.create tak, by  */
/* sesja była tworzona raz i reuse'owana. Config jest czytany z OPFS   */
/* na żywo, więc strojenie głosu/tempa działa bez przeładowania.       */
/* ------------------------------------------------------------------ */
let cachePatched = false;
const sessionCache = new Map<number, Promise<unknown>>();

export async function enableSessionCache(): Promise<void> {
  if (cachePatched) return;
  const ort = await import('onnxruntime-web');
  const IS = ort.InferenceSession as unknown as {
    create: (model: ArrayBuffer | Uint8Array | string, opts?: unknown) => Promise<unknown>;
  };
  const orig = IS.create;
  IS.create = (model, opts) => {
    if (typeof model === 'string') return orig(model, opts);
    const buf = model instanceof Uint8Array ? (model.buffer as ArrayBuffer) : model;
    const key = buf.byteLength;
    let p = sessionCache.get(key);
    if (!p) {
      p = orig(buf, opts);
      sessionCache.set(key, p);
      p.catch(() => sessionCache.delete(key));
    }
    return p;
  };
  cachePatched = true;
}

export function clearSessionCache(): void {
  sessionCache.clear();
}

/* ------------------------------------------------------------------ */
/* Profile głosu — strojenie barwy i tempa przez config w OPFS.        */
/* ------------------------------------------------------------------ */
export interface VoiceProfile {
  id: string;
  name: string;
  hint: string;
  noise_scale: number;
  noise_w: number;
  length_scale: number;
}

export const VOICE_PROFILES: VoiceProfile[] = [
  { id: 'natural', name: 'Naturalny', hint: 'zbalansowany', noise_scale: 0.62, noise_w: 0.75, length_scale: 0.96 },
  { id: 'clean', name: 'Czysty', hint: 'mniej szumu', noise_scale: 0.48, noise_w: 0.58, length_scale: 0.96 },
  { id: 'warm', name: 'Ciepły', hint: 'więcej ekspresji', noise_scale: 0.72, noise_w: 0.9, length_scale: 1.0 },
  { id: 'fast', name: 'Szybki', hint: 'żwawsza mowa', noise_scale: 0.55, noise_w: 0.68, length_scale: 0.86 },
];

export const DEFAULT_PROFILE = VOICE_PROFILES.find((p) => p.id === 'warm') ?? VOICE_PROFILES[0];

/** Zapisuje parametry profilu do configu własnego głosu w OPFS (działa od razu). */
export async function applyVoiceProfile(p: VoiceProfile): Promise<void> {
  try {
    const dir = await piperDir(false);
    const fh = await dir.getFileHandle(CUSTOM_CFG);
    const cfg = JSON.parse(await (await fh.getFile()).text());
    cfg.inference = {
      ...(cfg.inference ?? {}),
      noise_scale: p.noise_scale,
      noise_w: p.noise_w,
      length_scale: p.length_scale,
    };
    await writeFile(dir, CUSTOM_CFG, new Blob([JSON.stringify(cfg)], { type: 'application/json' }));
  } catch {
    /* brak własnego głosu — profile dotyczą tylko klonu */
  }
}

/** Dzieli tekst na zdania (do streamingu — pierwsze zdanie gra od razu). */
export function splitSentences(text: string): string[] {
  const parts = text.match(/[^.!?…]+[.!?…]+|[^.!?…]+$/g) ?? [text];
  return parts.map((s) => s.trim()).filter(Boolean);
}

/**
 * Wczytuje głos opublikowany przez GitHub Actions (/voice/zayra.onnx).
 * Nie nadpisuje już zainstalowanego głosu. Nigdy nie wymaga ręcznego wgrywania.
 */
export const tryLoadPublishedVoice = (onProgress?: (p: number) => void): Promise<boolean> =>
  ensureCustomVoice(onProgress);
