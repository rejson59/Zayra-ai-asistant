/**
 * Słuch Zayry. Dwa tory:
 *  - 'offline': własny mikrofon + Whisper w przeglądarce (nie zależy od Google),
 *  - 'browser': Web Speech API (szybki, ale wymaga usługi przeglądarki).
 */
import { startStt, type SttCallbacks, type SttHandle } from './stt';

export type HearingMode = 'offline' | 'browser';

const KEY = 'zayra-hearing';
export const getHearingMode = (): HearingMode =>
  localStorage.getItem(KEY) === 'browser' ? 'browser' : 'offline';
export const setHearingMode = (m: HearingMode) => localStorage.setItem(KEY, m);

export type AsrQuality = 'fast' | 'accurate';
const QKEY = 'zayra-hearing-quality';
export const getAsrQuality = (): AsrQuality =>
  localStorage.getItem(QKEY) === 'accurate' ? 'accurate' : 'fast';
export const setAsrQuality = (q: AsrQuality) => {
  localStorage.setItem(QKEY, q);
  worker?.postMessage({ type: 'quality', quality: q });
};

const LKEY = 'zayra-hearing-live';
/** Podgląd w trakcie mówienia obciąża CPU i opóźnia wynik końcowy. */
export const getLivePreview = (): boolean => localStorage.getItem(LKEY) === '1';
export const setLivePreview = (v: boolean) => localStorage.setItem(LKEY, v ? '1' : '0');

export interface OfflineCallbacks extends SttCallbacks {
  onStatus?: (s: string | null) => void;
  onLevel?: (level: number) => void;
  /** Ile sekund już nagrano — żeby było widać, że mikrofon zbiera dźwięk. */
  onSeconds?: (s: number) => void;
}

let worker: Worker | null = null;
let ready = false;
let seq = 0;
const pending = new Map<number, { resolve: (t: string) => void; reject: (e: Error) => void }>();

function getWorker(onStatus?: (s: string | null) => void, onError?: (e: string) => void): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./asr-worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (e: MessageEvent) => {
    const d = e.data as {
      type?: string;
      id?: number;
      text?: string;
      message?: string;
      ratio?: number;
      mb?: number;
      totalMb?: number;
    };
    if (d.type === 'progress') {
      const pct = Math.round(Math.min(1, d.ratio ?? 0) * 100);
      const mb = d.mb ?? 0;
      const totalMb = d.totalMb ?? 0;
      onStatus?.(
        pct >= 100
          ? 'Przygotowuję słuch…'
          : `Pobieram słuch… ${pct}%${totalMb > 1 ? ` (${mb.toFixed(0)}/${totalMb.toFixed(0)} MB)` : ''}`,
      );
    } else if (d.type === 'ready') {
      ready = true;
      onStatus?.(null);
    } else if (d.type === 'result') {
      const p = pending.get(d.id ?? 0);
      pending.delete(d.id ?? 0);
      p?.resolve(d.text ?? '');
    } else if (d.type === 'error') {
      const p = pending.get(d.id ?? 0);
      pending.delete(d.id ?? 0);
      const err = new Error(d.message ?? 'Błąd rozpoznawania');
      if (p) p.reject(err);
      else onError?.(err.message);
    }
  };
  worker.onerror = () => onError?.('Nie udało się uruchomić słuchu offline.');
  worker.postMessage({ type: 'quality', quality: getAsrQuality() });
  return worker;
}

/** Pobiera model z wyprzedzeniem, żeby pierwsze pytanie nie czekało. */
export function preloadHearing(onStatus?: (s: string | null) => void): void {
  if (ready) return;
  getWorker(onStatus).postMessage({ type: 'load' });
}

export const hearingReady = () => ready;

function transcribe(audio: Float32Array, w: Worker): Promise<string> {
  const id = ++seq;
  return new Promise<string>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    w.postMessage({ type: 'transcribe', id, audio }, [audio.buffer]);
  });
}

/** Zmienia częstotliwość próbkowania na 16 kHz (tego wymaga Whisper). */
function resample(input: Float32Array, from: number, to = 16000): Float32Array {
  if (from === to) return input;
  const ratio = from / to;
  const len = Math.floor(input.length / ratio);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const frac = pos - i0;
    out[i] = input[i0] * (1 - frac) + input[i1] * frac;
  }
  return out;
}

/**
 * Przygotowanie nagrania: ucina ciszę na brzegach i wyrównuje głośność.
 * Whisper gubi się na cichym dźwięku i „dopowiada” rzeczy w ciszy.
 */
function tidy(input: Float32Array, rate: number): Float32Array {
  const gate = 0.008;
  let first = 0;
  let last = input.length - 1;
  while (first < input.length && Math.abs(input[first]) < gate) first++;
  while (last > first && Math.abs(input[last]) < gate) last--;
  if (last <= first) return new Float32Array(0);
  const pad = Math.floor(rate * 0.2);
  first = Math.max(0, first - pad);
  last = Math.min(input.length - 1, last + pad);
  const slice = input.subarray(first, last + 1);
  let peak = 0;
  for (let i = 0; i < slice.length; i++) peak = Math.max(peak, Math.abs(slice[i]));
  const gain = peak > 0.001 ? Math.min(6, 0.92 / peak) : 1;
  const out = new Float32Array(slice.length);
  for (let i = 0; i < slice.length; i++) out[i] = slice[i] * gain;
  return out;
}

/** Nasłuch offline: zbiera dźwięk z mikrofonu, po zatrzymaniu rozpoznaje po polsku. */
export function startOfflineStt(cb: OfflineCallbacks): SttHandle | null {
  let stream: MediaStream | null = null;
  let ctx: AudioContext | null = null;
  let node: ScriptProcessorNode | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  const chunks: Float32Array[] = [];
  let stopped = false;
  let sampleRate = 48000;
  let settle: (t: string) => void = () => {};
  const done = new Promise<string>((r) => {
    settle = r;
  });

  let ticker: ReturnType<typeof setInterval> | null = null;
  let partialBusy = false;
  let lastPartialAt = 0;

  const cleanup = () => {
    if (ticker) clearInterval(ticker);
    ticker = null;
    try {
      node?.disconnect();
      source?.disconnect();
    } catch {
      /* ignore */
    }
    stream?.getTracks().forEach((t) => t.stop());
    void ctx?.close();
    node = null;
    source = null;
    stream = null;
    ctx = null;
  };

  const snapshot = (maxSeconds: number): Float32Array => {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const keep = Math.min(total, Math.floor(sampleRate * maxSeconds));
    const out = new Float32Array(keep);
    let need = keep;
    for (let i = chunks.length - 1; i >= 0 && need > 0; i--) {
      const c = chunks[i];
      const take = Math.min(c.length, need);
      out.set(c.subarray(c.length - take), need - take);
      need -= take;
    }
    return out;
  };

  /** Podgląd na żywo: co kilka sekund rozpoznaje ostatni fragment. */
  const startTicker = () => {
    ticker = setInterval(() => {
      if (stopped) return;
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const dur = total / sampleRate;
      cb.onSeconds?.(dur);
      if (!getLivePreview()) return;
      if (partialBusy || dur < 2.5) return;
      if (Date.now() - lastPartialAt < 5000) return;
      partialBusy = true;
      lastPartialAt = Date.now();
      const audio = tidy(resample(snapshot(8), sampleRate), 16000);
      if (audio.length < 1600) {
        partialBusy = false;
        return;
      }
      const w = getWorker(cb.onStatus, cb.onError);
      void transcribe(audio, w)
        .then((text) => {
          if (!stopped && text) cb.onInterim?.(text);
        })
        .catch(() => {
          /* podgląd jest dodatkiem — błąd nie przerywa nagrywania */
        })
        .finally(() => {
          partialBusy = false;
        });
    }, 600);
  };

  const finish = async () => {
    if (stopped) return;
    stopped = true;
    cleanup();
    const total = chunks.reduce((n, c) => n + c.length, 0);
    if (total < sampleRate * 0.25) {
      cb.onFinal?.('');
      settle('');
      return;
    }
    const merged = new Float32Array(total);
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.length;
    }
    const audio = tidy(resample(merged, sampleRate), 16000);
    if (audio.length < 1600) {
      cb.onFinal?.('');
      settle('');
      return;
    }
    const t0 = Date.now();
    cb.onStatus?.('Rozpoznaję mowę…');
    const tick = setInterval(() => {
      cb.onStatus?.(`Rozpoznaję mowę… ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    }, 250);
    try {
      const w = getWorker(cb.onStatus, cb.onError);
      const text = await transcribe(audio, w);
      clearInterval(tick);
      cb.onStatus?.(null);
      if (text) cb.onInterim?.(text);
      cb.onFinal?.(text);
      settle(text);
    } catch (err) {
      clearInterval(tick);
      cb.onStatus?.(null);
      cb.onError?.(err instanceof Error ? err.message : 'Błąd rozpoznawania');
      cb.onFinal?.('');
      settle('');
    }
  };

  void (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      try {
        // 16 kHz od razu: przeglądarka przeskaluje dźwięk porządnie, bez zniekształceń
        ctx = new Ctor({ sampleRate: 16000 });
      } catch {
        ctx = new Ctor();
      }
      await ctx.resume();
      sampleRate = ctx.sampleRate;
      source = ctx.createMediaStreamSource(stream);
      node = ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = (ev) => {
        if (stopped) return;
        const input = ev.inputBuffer.getChannelData(0);
        chunks.push(new Float32Array(input));
        if (cb.onLevel) {
          let sum = 0;
          for (let i = 0; i < input.length; i += 8) sum += input[i] * input[i];
          cb.onLevel(Math.min(1, Math.sqrt(sum / (input.length / 8)) * 6));
        }
      };
      source.connect(node);
      node.connect(ctx.destination);
      // model może się pobierać równolegle z mówieniem
      preloadHearing(cb.onStatus);
      startTicker();
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      cb.onError?.(name === 'NotAllowedError' ? 'not-allowed' : 'audio-capture');
      cleanup();
      settle('');
    }
  })();

  return {
    stop: () => void finish(),
    abort: () => {
      stopped = true;
      cleanup();
      settle('');
    },
    done,
  };
}

/** Wspólny punkt wejścia — wybiera tor zgodnie z ustawieniem. */
export function startHearing(cb: OfflineCallbacks): SttHandle | null {
  return getHearingMode() === 'browser' ? startStt(cb) : startOfflineStt(cb);
}
