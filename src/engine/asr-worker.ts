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

const MODEL = 'Xenova/whisper-tiny';

type Asr = (audio: Float32Array, opts: Record<string, unknown>) => Promise<{ text?: string }>;
let loading: Promise<Asr> | null = null;

function load(): Promise<Asr> {
  if (!loading) {
    loading = pipeline('automatic-speech-recognition', MODEL, {
      dtype: 'q8',
      device: 'wasm',
      progress_callback: (p: unknown) => {
        const q = p as { status?: string; file?: string; loaded?: number; total?: number };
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
      const out = await asr(data.audio, {
        language: 'polish',
        task: 'transcribe',
        chunk_length_s: 30,
        stride_length_s: 5,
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
