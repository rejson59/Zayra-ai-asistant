/// <reference lib="webworker" />
/** Zapasowe rozpoznawanie mowy offline (Whisper tiny). Jeden model, bez opcji. */
import { pipeline, env } from '@huggingface/transformers';

env.allowLocalModels = false;

// Paczka zawiera tylko jednowątkowy wariant WASM (asyncify).
// Wymuszenie wielu wątków zawieszało silnik — nie zmieniać.
try {
  const wasm = (env.backends as unknown as { onnx?: { wasm?: Record<string, unknown> } })?.onnx
    ?.wasm;
  if (wasm) {
    wasm.numThreads = 1;
    wasm.proxy = false;
  }
} catch {
  /* starsze wersje */
}

const MODEL = 'Xenova/whisper-tiny';

type Asr = (audio: Float32Array, opts: Record<string, unknown>) => Promise<{ text?: string }>;
let loading: Promise<Asr> | null = null;

/** Postęp ze wszystkich plików razem, nigdy się nie cofa. */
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
  highWater = Math.max(highWater, sumTotal ? sumLoaded / sumTotal : 0);
  self.postMessage({
    type: 'progress',
    ratio: highWater,
    mb: sumLoaded / 1048576,
    totalMb: sumTotal / 1048576,
  });
}

async function make(device: 'webgpu' | 'wasm'): Promise<Asr> {
  return (await pipeline('automatic-speech-recognition', MODEL, {
    dtype: 'q8',
    device,
    progress_callback: reportProgress,
  })) as unknown as Asr;
}

function load(): Promise<Asr> {
  if (!loading) {
    const gpu = typeof navigator !== 'undefined' && 'gpu' in navigator;
    let onGpu = false;
    loading = (
      gpu
        ? make('webgpu')
            .then((a) => {
              onGpu = true;
              return a;
            })
            .catch(() => make('wasm'))
        : make('wasm')
    ).then(async (asr) => {
      self.postMessage({ type: 'progress', ratio: 1, mb: 0, totalMb: 0 });
      self.postMessage({ type: 'device', device: onGpu ? 'GPU' : 'CPU' });
      // rozgrzewka w tle — pierwsze pytanie nie płaci za inicjalizację
      try {
        await asr(new Float32Array(16000), { language: 'polish', task: 'transcribe' });
      } catch {
        /* opcjonalne */
      }
      return asr;
    });
    loading.catch(() => {
      loading = null;
    });
  }
  return loading;
}

self.onmessage = async (e: MessageEvent) => {
  const data = e.data as { type?: string; id?: number; audio?: Float32Array };
  const id = data?.id ?? 0;
  try {
    if (data?.type === 'load') {
      await load();
      self.postMessage({ type: 'ready' });
      return;
    }
    if (data?.type === 'transcribe' && data.audio) {
      const asr = await load();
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
