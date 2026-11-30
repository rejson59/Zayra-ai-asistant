/** Pomiar etapów odpowiedzi — żeby było widać, co naprawdę zajmuje czas. */
export interface Perf {
  asr: number;
  brain: number;
  voice: number;
  total: number;
}

const KEY = 'zayra-perf';

export const setPerf = (p: Perf): void => {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* pełny storage */
  }
};

export const getPerf = (): Perf | null => {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? 'null') as Perf | null;
  } catch {
    return null;
  }
};

export const fmt = (ms: number): string => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
