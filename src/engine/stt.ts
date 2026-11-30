/** Rozpoznawanie mowy po polsku (Web Speech API). Zwraca transkrypt na żywo i po zakończeniu. */
export const sttSupported = (): boolean =>
  typeof window !== 'undefined' &&
  ('SpeechRecognition' in window || 'webkitSpeechRecognition' in window);

export interface SttCallbacks {
  onInterim?: (text: string) => void;
  onFinal?: (text: string) => void;
  onError?: (err: string) => void;
}

export interface SttHandle {
  stop: () => void;
  abort: () => void;
}

/** Błędy, po których nie ma sensu wznawiać nasłuchu. */
const FATAL = new Set([
  'not-allowed',
  'service-not-allowed',
  'audio-capture',
  'language-not-supported',
  'bad-grammar',
]);

export function startStt(cb: SttCallbacks): SttHandle | null {
  const Ctor =
    (window as unknown as { SpeechRecognition?: new () => any }).SpeechRecognition ??
    (window as unknown as { webkitSpeechRecognition?: new () => any }).webkitSpeechRecognition;
  if (!Ctor) return null;

  const rec = new Ctor();
  rec.lang = 'pl-PL';
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  let finalText = '';
  let stopped = false;
  let fatal = false;
  let restarts = 0;
  let lastInterim = '';

  rec.onresult = (e: any) => {
    restarts = 0; // jest kontakt z usługą — można wznawiać bez limitu
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      const txt = r[0]?.transcript ?? '';
      if (r.isFinal) finalText += txt + ' ';
      else interim += txt;
    }
    lastInterim = interim;
    cb.onInterim?.((finalText + interim).trim());
  };

  rec.onerror = (e: any) => {
    const err = String(e?.error ?? 'unknown');
    if (FATAL.has(err)) {
      fatal = true;
      cb.onError?.(err);
      return;
    }
    // 'no-speech' / 'aborted' / 'network' — chwilowe; onend spróbuje wznowić
    if (err !== 'no-speech' && err !== 'aborted') cb.onError?.(err);
  };

  // Chrome kończy sesję po kilku sekundach ciszy — bez wznowienia Zayra głuchnie.
  rec.onend = () => {
    if (stopped || fatal) {
      if (!stopped) stopped = true;
      cb.onFinal?.((finalText + lastInterim).trim());
      return;
    }
    if (restarts < 30) {
      restarts += 1;
      try {
        rec.start();
        return;
      } catch {
        /* już wystartowało albo przeglądarka nie pozwala */
      }
    }
    stopped = true;
    cb.onFinal?.((finalText + lastInterim).trim());
  };

  try {
    rec.start();
  } catch {
    return null;
  }

  return {
    stop: () => {
      stopped = true;
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
      // gdyby onend nie odpalił, i tak oddaj to, co usłyszeliśmy
      setTimeout(() => cb.onFinal?.((finalText + lastInterim).trim()), 120);
    },
    abort: () => {
      stopped = true;
      fatal = true;
      try {
        rec.abort();
      } catch {
        /* ignore */
      }
    },
  };
}
