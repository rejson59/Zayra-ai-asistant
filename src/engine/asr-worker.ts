/// <reference lib="webworker" />
/** Offline'owe rozpoznawanie mowy (Whisper, WASM). Bez Google, bez internetu po pobraniu. */
import { pipeline, env } from '@huggingface/transformers';

env.allowLocalModels = false;

// GitHub Pages nie ma COOP/COEP, więc SharedArrayBuffer jest niedostępny.
// Wymuś jeden wątek — inaczej WASM nie wystartuje.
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

/** tiny mylił polskie końcówki („Kim jest te"). base/small są wyraźnie trafniejsze. */
export const ASR_MODELS = {
  fast: 'Xenova/whisper-base',
  accurate: 'Xenova/whisper-small',
} as const;
export type AsrQuality = keyof typeof ASR_MODELS;

type Asr = (audio: Float32Array, opts: Record<string, unknown>) => Promise<{ text?: string }>;
const loaded = new Map<string, Promise<Asr>>();
let current: AsrQuality = 'fast';

function load(quality: AsrQuality): Promise<Asr> {
  const model = ASR_MODELS[quality];
  let p = loaded.get(model);
  if (!p) {
    p = pipeline('automatic-speech-recognition', model, {
      dtype: 'q8',
      device: 'wasm',
      progress_callback: (raw: unknown) => {
        const q = raw as { status?: string; file?: string; loaded?: number; total?: number };
        if (q?.status === 'progress' && q.total) {
          self.postMessage({
            type: 'progress',
            file: q.file,
            ratio: Math.min(1, (q.loaded ?? 0) / q.total),
          });
        } else if (q?.status === 'done') {
          self.postMessage({ type: 'progress', file: q.file, ratio: 1 });
        }
      },
    }) as unknown as Promise<Asr>;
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
  };
  const id = data?.id ?? 0;
  try {
    if (data?.quality) current = data.quality;
    if (data?.type === 'load') {
      await load(current);
      self.postMessage({ type: 'ready', quality: current });
      return;
    }
    if (data?.type === 'transcribe' && data.audio) {
      const asr = await load(current);
      const out = await asr(data.audio, {
        language: 'polish',
        task: 'transcribe',
        chunk_length_s: 30,
        stride_length_s: 5,
        // krótkie pytania: bez powtórek i bez „dopowiadania” ciszy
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
