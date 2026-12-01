/**
 * Słuch Zayry — dwie drogi, bez dodatkowych pokręteł:
 *  - 'browser' (domyślnie): rozpoznawanie przeglądarki, wynik od razu, bez pobierania,
 *  - 'offline': zapasowo Whisper w przeglądarce, gdy przeglądarka nie rozpoznaje mowy.
 */
import { startStt, type SttCallbacks, type SttHandle } from './stt';

export type HearingMode = 'browser' | 'offline';

const KEY = 'zayra-hearing';
export const getHearingMode = (): HearingMode =>
  localStorage.getItem(KEY) === 'offline' ? 'offline' : 'browser';
export const setHearingMode = (m: HearingMode) => localStorage.setItem(KEY, m);

export interface OfflineCallbacks extends SttCallbacks {
  onStatus?: (s: string | null) => void;
  onLevel?: (level: number) => void;
  onSeconds?: (s: number) => void;
  /** Gotowe nagranie do odsłuchu (test w ustawieniach). */
  onAudio?: (blob: Blob, seconds: number) => void;
}

let worker: Worker | null = null;
let ready = false;
let device = '';
let seq = 0;
const pending = new Map<number, { resolve: (t: string) => void; reject: (e: Error) => void }>();

export const asrDevice = () => device;
export const hearingReady = () => ready;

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
      device?: string;
    };
    if (d.type === 'progress') {
      const pct = Math.round(Math.min(1, d.ratio ?? 0) * 100);
      const totalMb = d.totalMb ?? 0;
      onStatus?.(
        pct >= 100
          ? 'Przygotowuję słuch…'
          : `Pobieram słuch… ${pct}%${totalMb > 1 ? ` (${(d.mb ?? 0).toFixed(0)}/${totalMb.toFixed(0)} MB)` : ''}`,
      );
    } else if (d.type === 'device') {
      device = d.device ?? '';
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
  return worker;
}

export function preloadHearing(onStatus?: (s: string | null) => void): void {
  if (ready) return;
  getWorker(onStatus).postMessage({ type: 'load' });
}

function transcribe(audio: Float32Array, w: Worker): Promise<string> {
  const id = ++seq;
  return new Promise<string>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    w.postMessage({ type: 'transcribe', id, audio }, [audio.buffer]);
  });
}

type AudioCtor = new (opts?: AudioContextOptions) => AudioContext;
const audioCtor = (): AudioCtor =>
  window.AudioContext ??
  (window as unknown as { webkitAudioContext: AudioCtor }).webkitAudioContext;

/** Dekoduje nagranie i przeskalowuje do 16 kHz resamplerem przeglądarki. */
async function blobTo16k(blob: Blob): Promise<Float32Array> {
  const bytes = await blob.arrayBuffer();
  const Ctor = audioCtor();
  const ctx = new Ctor();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(bytes);
  } finally {
    void ctx.close();
  }
  if (decoded.sampleRate === 16000) return new Float32Array(decoded.getChannelData(0));
  const frames = Math.max(1, Math.ceil(decoded.duration * 16000));
  const off = new OfflineAudioContext(1, frames, 16000);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start();
  const rendered = await off.startRendering();
  return new Float32Array(rendered.getChannelData(0));
}

/** Ucina ciszę na brzegach i wyrównuje głośność. */
function tidy(input: Float32Array): Float32Array {
  const gate = 0.008;
  let first = 0;
  let last = input.length - 1;
  while (first < input.length && Math.abs(input[first]) < gate) first++;
  while (last > first && Math.abs(input[last]) < gate) last--;
  if (last <= first) return new Float32Array(0);
  const pad = 3200; // 0,2 s przy 16 kHz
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

function pickMime(): string {
  for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

/** Nasłuch offline: nagrywa, po zatrzymaniu rozpoznaje po polsku. */
export function startOfflineStt(cb: OfflineCallbacks): SttHandle | null {
  let stream: MediaStream | null = null;
  let recorder: MediaRecorder | null = null;
  let ctx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
  const parts: Blob[] = [];
  let stopped = false;
  let startedAt = 0;
  let settle: (t: string) => void = () => {};
  const done = new Promise<string>((r) => {
    settle = r;
  });

  const cleanup = () => {
    if (ticker) clearInterval(ticker);
    ticker = null;
    try {
      analyser?.disconnect();
    } catch {
      /* ignore */
    }
    stream?.getTracks().forEach((t) => t.stop());
    void ctx?.close();
    analyser = null;
    ctx = null;
    stream = null;
  };

  const finish = () => {
    if (stopped) return;
    stopped = true;
    const rec = recorder;
    const seconds = startedAt ? (Date.now() - startedAt) / 1000 : 0;
    if (!rec || rec.state === 'inactive') {
      cleanup();
      cb.onFinal?.('');
      settle('');
      return;
    }
    rec.onstop = () => {
      cleanup();
      void (async () => {
        const blob = new Blob(parts, { type: rec.mimeType || 'audio/webm' });
        cb.onAudio?.(blob, seconds);
        if (blob.size < 1200 || seconds < 0.3) {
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
          const audio = tidy(await blobTo16k(blob));
          const text = audio.length < 1600 ? '' : await transcribe(audio, getWorker(cb.onStatus, cb.onError));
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
      })();
    };
    try {
      rec.stop();
    } catch {
      cleanup();
      cb.onFinal?.('');
      settle('');
    }
  };

  void (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const mime = pickMime();
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size) parts.push(e.data);
      };
      recorder.start(250);
      startedAt = Date.now();

      // analiza tylko do słupków — nie dotyka nagrania
      const Ctor = audioCtor();
      ctx = new Ctor();
      await ctx.resume();
      ctx.createMediaStreamSource(stream).connect((analyser = ctx.createAnalyser()));
      analyser.fftSize = 1024;
      const buf = new Uint8Array(analyser.fftSize);

      ticker = setInterval(() => {
        if (stopped) return;
        cb.onSeconds?.((Date.now() - startedAt) / 1000);
        if (!analyser) return;
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i += 4) {
          const v = (buf[i] - 128) / 128;
          sum += v * v;
        }
        cb.onLevel?.(Math.min(1, Math.sqrt(sum / (buf.length / 4)) * 6));
      }, 400);

      preloadHearing(cb.onStatus);
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      cb.onError?.(name === 'NotAllowedError' ? 'not-allowed' : 'audio-capture');
      cleanup();
      settle('');
    }
  })();

  return {
    stop: finish,
    abort: () => {
      stopped = true;
      try {
        if (recorder && recorder.state !== 'inactive') recorder.stop();
      } catch {
        /* ignore */
      }
      cleanup();
      settle('');
    },
    done,
  };
}

/** Wspólny punkt wejścia. */
export function startHearing(cb: OfflineCallbacks): SttHandle | null {
  return getHearingMode() === 'offline' ? startOfflineStt(cb) : startStt(cb);
}
