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
    };
    if (d.type === 'progress') {
      onStatus?.(`Pobieram słuch offline… ${Math.round((d.ratio ?? 0) * 100)}%`);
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
      if (partialBusy || dur < 1.5) return;
      if (Date.now() - lastPartialAt < 2600) return;
      partialBusy = true;
      lastPartialAt = Date.now();
      const audio = resample(snapshot(14), sampleRate);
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
    const audio = resample(merged, sampleRate);
    cb.onStatus?.('Rozpoznaję mowę…');
    try {
      const w = getWorker(cb.onStatus, cb.onError);
      const text = await transcribe(audio, w);
      cb.onStatus?.(null);
      if (text) cb.onInterim?.(text);
      cb.onFinal?.(text);
      settle(text);
    } catch (err) {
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
      ctx = new Ctor();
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
