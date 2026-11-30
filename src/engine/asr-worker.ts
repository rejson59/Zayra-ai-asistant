/// <reference lib="webworker" />
/** Offline'owe rozpoznawanie mowy (Whisper). Bez Google, bez internetu po pobraniu. */
import { pipeline, env } from '@huggingface/transformers';

env.allowLocalModels = false;

// GitHub Pages nie ma COOP/COEP, więc SharedArrayBuffer jest niedostępny.
// Wymuś jeden wątek WASM — inaczej runtime nie wystartuje.
const isolated = (self as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
const threads = isolated ? Math.max(1, Math.min(4, navigator.hardwareConcurrency || 2)) : 1;
try {
  const wasm = (env.backends as unknown as { onnx?: { wasm?: Record<string, unknown> } })?.onnx
    ?.wasm;
  if (wasm) {
    // bez izolacji (COOP/COEP) SharedArrayBuffer nie istnieje -> tylko 1 wątek
    wasm.numThreads = threads;
    wasm.proxy = false;
  }
} catch {
  /* starsze wersje */
}

/** tiny mylił polskie końcówki („Kim jest te"). base/small są wyraźnie trafniejsze. */
export const ASR_MODELS = {
  instant: 'Xenova/whisper-tiny',
  fast: 'Xenova/whisper-base',
  accurate: 'Xenova/whisper-small',
} as const;
export type AsrQuality = keyof typeof ASR_MODELS;

type Asr = (audio: Float32Array, opts: Record<string, unknown>) => Promise<{ text?: string }>;
const loaded = new Map<string, Promise<Asr>>();
let current: AsrQuality = 'fast';

/** Postęp liczony ze WSZYSTKICH plików razem — inaczej procent skacze przy każdym pliku. */
const files = new Map<string, { loaded: number; total: number }>();
let highWater = 0;
function reportProgress(raw: unknown) {
  const q = raw as { status?: string; file?: string; loaded?: number; total?: number };
  if (!q?.file) return;
  const rec = files.get(q.file) ?? { loaded: 0, total: 0 };
  if (q.status === 'progress' && q.total) {
    rec.loaded = q.loaded ?? 0;
    rec.total = q.total;
  } else if (q.status === 'done') {
    rec.loaded = rec.total || rec.loaded;
  }
  files.set(q.file, rec);
  let sumLoaded = 0;
  let sumTotal = 0;
  for (const f of files.values()) {
    sumLoaded += f.loaded;
    sumTotal += f.total;
  }
  const ratio = sumTotal ? sumLoaded / sumTotal : 0;
  highWater = Math.max(highWater, ratio); // nigdy nie cofaj paska
  self.postMessage({
    type: 'progress',
    ratio: highWater,
    mb: sumLoaded / 1048576,
    totalMb: sumTotal / 1048576,
  });
}

async function make(model: string, device: 'webgpu' | 'wasm'): Promise<Asr> {
  return (await pipeline('automatic-speech-recognition', model, {
    dtype: 'q8',
    device,
    progress_callback: reportProgress,
  })) as unknown as Asr;
}

function load(quality: AsrQuality): Promise<Asr> {
  const model = ASR_MODELS[quality];
  let p = loaded.get(model);
  if (!p) {
    // GPU bywa kilka razy szybszy niż WASM; gdy nie ma — wracamy do CPU
    const gpu = typeof navigator !== 'undefined' && 'gpu' in navigator;
    let onGpu = false;
    p = (
      gpu
        ? make(model, 'webgpu')
            .then((a) => {
              onGpu = true;
              return a;
            })
            .catch(() => make(model, 'wasm'))
        : make(model, 'wasm')
    ).then(async (asr) => {
      self.postMessage({ type: 'progress', ratio: 1, mb: 0, totalMb: 0 });
      self.postMessage({
        type: 'device',
        device: onGpu ? 'GPU' : `CPU · ${threads} ${threads === 1 ? 'wątek' : 'wątki'}`,
      });
      // rozgrzewka: pierwsze rozpoznanie jest najdroższe, niech wypadnie w tle
      try {
        await asr(new Float32Array(16000), { language: 'polish', task: 'transcribe' });
      } catch {
        /* rozgrzewka jest opcjonalna */
      }
      return asr;
    });
    p.catch(() => loaded.delete(model));
    loaded.set(model, p);
  }
  return p;
}

self.onmessage = async (e: MessageEvent) => {
  const data = e.data as {
    type?: string;
    id?: number;
    audio?: Float32Array;
    quality?: AsrQuality;
    stale?: boolean;
  };
  const id = data?.id ?? 0;
  try {
    if (data?.quality && data.quality !== current) {
      current = data.quality;
      files.clear();
      highWater = 0;
    }
    if (data?.type === 'load') {
      await load(current);
      self.postMessage({ type: 'ready', quality: current });
      return;
    }
    if (data?.type === 'transcribe' && data.audio) {
      const asr = await load(current);
      // krótkie pytanie = jedno przejście; dzielenie na kawałki tylko dla długich nagrań
      const long = data.audio.length > 16000 * 25;
      const out = await asr(data.audio, {
        language: 'polish',
        task: 'transcribe',
        ...(long ? { chunk_length_s: 30, stride_length_s: 5 } : {}),
        no_repeat_ngram_size: 3,
        return_timestamps: false,
      });
      self.postMessage({ type: 'result', id, text: (out?.text ?? '').trim() });
    }
  } catch (err) {
    self.postMessage({
      type: 'error',
      id,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
