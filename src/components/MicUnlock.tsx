import { motion } from 'motion/react';
import { Check, Copy, ExternalLink, Loader2, Mic, MicOff, RefreshCw, X } from 'lucide-react';
import { useState } from 'react';
import { PUBLIC_URL, copyAppUrl, openTopLevel, requestMic, type MicState } from '../engine/mic';

interface Props {
  state: MicState;
  onClose: () => void;
  onReady: () => void;
}

const COPY: Record<MicState, { title: string; body: string }> = {
  framed: {
    title: 'Podgląd blokuje mikrofon',
    body: 'Ten podgląd nie przepuszcza mikrofonu. Zayra ma jednak swój stały adres w internecie — otwórz go poniżej, a mikrofon zadziała normalnie. To zwykła strona, nie podgląd.',
  },
  denied: {
    title: 'Mikrofon jest wyłączony dla tej strony',
    body: 'Kliknij ikonę obok adresu strony (kłódka lub suwaki), ustaw Mikrofon na „Zezwalaj” i wróć tutaj. Potem sprawdź ponownie.',
  },
  prompt: {
    title: 'Zayra potrzebuje zgody na mikrofon',
    body: 'Kliknij poniżej, a przeglądarka zapyta o zgodę. Wybierz „Zezwól” — zapamięta to na przyszłość.',
  },
  'no-device': {
    title: 'Nie widzę mikrofonu',
    body: 'Podłącz mikrofon albo sprawdź, czy system nie ma go wyciszonego. Możesz też wybrać inne urządzenie w ustawieniach systemu.',
  },
  insecure: {
    title: 'Potrzebne jest bezpieczne połączenie',
    body: 'Mikrofon działa tylko przez HTTPS. Otwórz Zayrę pod adresem zaczynającym się od https://.',
  },
  unsupported: {
    title: 'Ta przeglądarka nie obsługuje mikrofonu',
    body: 'Najlepiej działa Chrome lub Edge. W Safari rozpoznawanie mowy bywa ograniczone — możesz zawsze napisać pytanie.',
  },
  ok: { title: 'Mikrofon działa ✓', body: 'Możesz mówić do Zayry.' },
  unknown: {
    title: 'Nie udało się włączyć mikrofonu',
    body: 'Spróbuj otworzyć Zayrę w nowej karcie i zezwolić na mikrofon. Zawsze możesz też napisać pytanie.',
  },
};

export function MicUnlock({ state, onClose, onReady }: Props) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<MicState | null>(null);
  const [copied, setCopied] = useState(false);
  const shown = result ?? state;
  const copy = COPY[shown];
  const framed = shown === 'framed';
  const canAsk = shown === 'prompt' || shown === 'denied' || shown === 'unknown';

  const ask = async () => {
    setBusy(true);
    const r = await requestMic();
    setBusy(false);
    setResult(r);
    if (r === 'ok') setTimeout(onReady, 700);
  };

  return (
    <>
      <div className="fixed inset-0 z-50 bg-black/30 backdrop-blur-[2px]" onClick={onClose} />
      <motion.div
        initial={{ opacity: 0, y: 10, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.2 }}
        className="fixed top-1/2 left-1/2 z-50 w-[min(23rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-3xl border border-line bg-surface p-5 shadow-xl shadow-black/20"
      >
        <div className="mb-3 flex items-start justify-between gap-3">
          <span
            className={`grid size-9 shrink-0 place-items-center rounded-full ${
              shown === 'ok' ? 'bg-accent-soft text-accent' : 'bg-surface2 text-dim'
            }`}
          >
            {shown === 'ok' ? <Mic size={17} /> : <MicOff size={17} />}
          </span>
          <button
            onClick={onClose}
            aria-label="Zamknij"
            className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-full text-dim transition-colors hover:bg-surface2 hover:text-ink"
          >
            <X size={13} />
          </button>
        </div>

        <h2 className="text-[15px] font-bold text-ink">{copy.title}</h2>
        <p className="mt-1.5 text-[12px] leading-relaxed text-dim">{copy.body}</p>

        <div className="mt-4 flex flex-col gap-2">
          {shown === 'ok' ? (
            <button
              onClick={onReady}
              className="flex cursor-pointer items-center justify-center gap-2 rounded-full bg-accent px-4 py-2 text-[12.5px] font-bold text-on-accent"
            >
              <Check size={14} /> Mów do Zayry
            </button>
          ) : framed ? (
            <>
              <button
                onClick={() => {
                  if (!openTopLevel()) void copyAppUrl().then(setCopied);
                }}
                className="flex cursor-pointer items-center justify-center gap-2 rounded-full bg-accent px-4 py-2 text-[12.5px] font-bold text-on-accent"
              >
                <ExternalLink size={14} /> Otwórz Zayrę (mikrofon działa)
              </button>
              <button
                onClick={() => void copyAppUrl().then(setCopied)}
                className="flex cursor-pointer items-center justify-center gap-2 rounded-full border border-line px-4 py-1.5 text-[11.5px] font-semibold text-dim transition-colors hover:text-ink"
              >
                {copied ? <Check size={13} /> : <Copy size={13} />}
                {copied ? 'Adres skopiowany' : 'Skopiuj adres Zayry'}
              </button>
              <p className="rounded-xl bg-surface2 px-2.5 py-1.5 text-[10px] leading-snug break-all text-dim">
                {PUBLIC_URL}
              </p>
              <p className="text-[10.5px] leading-snug text-dim">
                Na tej stronie kliknij mikrofon i wybierz „Zezwól”. Głos Zayry pobierze się tam raz
                (~64 MB) i potem działa offline.
              </p>
            </>
          ) : (
            <>
              {canAsk && (
                <button
                  onClick={ask}
                  disabled={busy}
                  className="flex cursor-pointer items-center justify-center gap-2 rounded-full bg-accent px-4 py-2 text-[12.5px] font-bold text-on-accent disabled:opacity-50"
                >
                  {busy ? <Loader2 size={14} className="animate-spin" /> : <Mic size={14} />}
                  {busy ? 'Sprawdzam…' : 'Włącz mikrofon'}
                </button>
              )}
              <button
                onClick={async () => {
                  setBusy(true);
                  const r = await requestMic();
                  setBusy(false);
                  setResult(r);
                  if (r === 'ok') setTimeout(onReady, 700);
                }}
                className="flex cursor-pointer items-center justify-center gap-2 rounded-full border border-line px-4 py-1.5 text-[11.5px] font-semibold text-dim transition-colors hover:text-ink"
              >
                <RefreshCw size={13} /> Sprawdź ponownie
              </button>
              <button
                onClick={() => {
                  if (!openTopLevel()) void copyAppUrl().then(setCopied);
                }}
                className="flex cursor-pointer items-center justify-center gap-1.5 text-[10.5px] font-semibold text-dim transition-colors hover:text-accent"
              >
                <ExternalLink size={11} /> {copied ? 'Adres skopiowany' : 'Otwórz w nowej karcie'}
              </button>
            </>
          )}
        </div>
      </motion.div>
    </>
  );
}
