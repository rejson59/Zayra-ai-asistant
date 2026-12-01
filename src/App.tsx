import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Captions,
  ExternalLink,
  Info,
  Keyboard,
  Loader2,
  Minimize2,
  Moon,
  Send,
  Square,
  Sun,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { VoiceId } from '@diffusionstudio/vits-web';
import type { VoiceState } from './engine/sim';
import type { Theme } from './engine/palette';
import { VoiceEngine } from './engine/audio';
import { speak, ttsSupported } from './engine/tts';
import {
  CUSTOM_SLOT,
  DEFAULT_PROFILE,
  VOICE_PROFILES,
  applyVoiceProfile,
  clearSessionCache,
  enableSessionCache,
  splitSentences,
  synthesize,
  tryLoadPublishedVoice,
  type VoiceProfile,
} from './engine/piper';
import {
  BRAINS,
  DEFAULT_BRAIN,
  answer,
  cleanAnswer,
  hasWebGPU,
  loadModel,
  localModelFor,
  type Brain,
  type ChatMessage,
} from './engine/llm';
import { sttSupported, type SttHandle } from './engine/stt';
import { getHearingMode, setHearingMode, startHearing } from './engine/hearing';
import { cleanupTurbo } from './engine/turbo';
import { setPerf } from './engine/perf';
import { diagnoseMic, isFramed, micPolicyAllowed, type MicState } from './engine/mic';
import { MicUnlock } from './components/MicUnlock';
import { Stage } from './components/Stage';
import { IconButton } from './components/IconButton';
import { StatusPill } from './components/StatusPill';
import { MicButton } from './components/MicButton';
import { LabPanel } from './components/LabPanel';
import { HelpMenu } from './components/HelpMenu';
import { VoiceSettings } from './components/VoiceSettings';
import { FloatingIsland } from './components/FloatingIsland';

const SENTENCE =
  'Jasne. Masz dziś trzy spotkania: o dziesiątej przegląd projektu, w południe lunch z Anną, a po południu krótki sync z zespołem.';
const WORDS = SENTENCE.split(' ');
const WORD_MS = 165;

const readTheme = (): Theme => {
  const saved = localStorage.getItem('zayra-theme');
  if (saved === 'dark' || saved === 'light') return saved;
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
};

export default function App() {
  const engineRef = useRef<VoiceEngine | null>(null);
  if (!engineRef.current) engineRef.current = new VoiceEngine();
  const engine = engineRef.current;

  const [theme, setTheme] = useState<Theme>(readTheme);
  const [state, setState] = useState<VoiceState>('idle');
  const [captions, setCaptions] = useState(() => localStorage.getItem('zayra-captions') !== 'off');
  const [voiceOn, setVoiceOn] = useState(() => localStorage.getItem('zayra-voice') !== 'off');
  const [voiceId, setVoiceId] = useState<VoiceId>(
    () => (localStorage.getItem('zayra-voice-id') as VoiceId) || 'pl_PL-gosia-medium',
  );
  const [profile, setProfile] = useState<VoiceProfile>(() => {
    const saved = localStorage.getItem('zayra-profile');
    return VOICE_PROFILES.find((p) => p.id === saved) ?? DEFAULT_PROFILE;
  });
  const profileRef = useRef(profile);
  profileRef.current = profile;
  const [micLive, setMicLive] = useState(false);
  const [islandMode, setIslandMode] = useState(false);
  const [revealed, setRevealed] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [captionText, setCaptionText] = useState(SENTENCE);
  const [heardText, setHeardText] = useState('');
  const [hearSeconds, setHearSeconds] = useState(0);
  const [hearLevel, setHearLevel] = useState(0);
  const [lastHeard, setLastHeard] = useState('');
  const perfRef = useRef({ t0: 0, asr: 0, brain: 0, voice: 0 });
  const [brain, setBrain] = useState<Brain>(() => {
    const saved = localStorage.getItem('zayra-brain');
    return BRAINS.find((m) => m.id === saved) ?? DEFAULT_BRAIN;
  });
  const [llmProgress, setLlmProgress] = useState<string | null>(null);
  const [askOpen, setAskOpen] = useState(false);
  const [askText, setAskText] = useState('');
  const [micBlocked, setMicBlocked] = useState(false);
  const [micHelp, setMicHelp] = useState<MicState | null>(null);
  const askOpenRef = useRef(askOpen);
  askOpenRef.current = askOpen;

  const stateRef = useRef(state);
  stateRef.current = state;
  const revealedRef = useRef(revealed);
  revealedRef.current = revealed;
  const voiceOnRef = useRef(voiceOn);
  voiceOnRef.current = voiceOn;
  const voiceIdRef = useRef(voiceId);
  voiceIdRef.current = voiceId;
  const genRef = useRef(0);
  // ustawiane synchronicznie — nie zależy od tego, kiedy React przerysuje
  const listeningRef = useRef(false);
  const captionTextRef = useRef(captionText);
  captionTextRef.current = captionText;
  const brainRef = useRef(brain);
  brainRef.current = brain;
  const transcriptRef = useRef('');
  const sttRef = useRef<SttHandle | null>(null);
  const historyRef = useRef<ChatMessage[]>([]);

  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const captionTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const speakRef = useRef<{ cancel: () => void } | null>(null);

  const clearTimers = () => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    if (captionTimer.current) {
      clearInterval(captionTimer.current);
      captionTimer.current = null;
    }
  };
  const later = (fn: () => void, ms: number) => {
    timers.current.push(setTimeout(fn, ms));
  };
  const cancelSpeech = () => {
    speakRef.current?.cancel();
    speakRef.current = null;
  };
  const showToast = (msg: string, ms = 2600) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), ms);
  };

  const startCaptionTimer = (interval = WORD_MS) => {
    if (captionTimer.current) clearInterval(captionTimer.current);
    captionTimer.current = setInterval(() => {
      const total = captionTextRef.current.split(/\s+/).filter(Boolean).length;
      setRevealed((r) => {
        if (r >= total) {
          if (captionTimer.current) {
            clearInterval(captionTimer.current);
            captionTimer.current = null;
          }
          return r;
        }
        return r + 1;
      });
    }, interval);
  };

  const finishSpeaking = () => {
    genRef.current++;
    clearTimers();
    cancelSpeech();
    engine.stopTts();
    engine.stopPlayback();
    setState('idle');
  };

  /** Czyta dowolny tekst głosem Zayry (Piper streaming zdaniowy + fallback). */
  const speakText = async (text: string, gen: number) => {
    setCaptionText(text);
    captionTextRef.current = text;
    setRevealed(0);
    const speakMs = text.split(/\s+/).filter(Boolean).length * WORD_MS + 700;

    if (voiceOnRef.current) {
      let started = false;
      try {
        const sentences = splitSentences(text);
        for (let i = 0; i < sentences.length; i++) {
          const blob = await synthesize(sentences[i], voiceIdRef.current);
          if (gen !== genRef.current) return;
          const buffer = await engine.decodeAudio(blob);
          if (gen !== genRef.current) return;
          if (!started) {
            started = true;
            engine.beginStream(() => finishSpeaking());
            setState('speaking');
            startCaptionTimer(Math.max(70, WORD_MS));
          }
          engine.enqueue(buffer);
        }
        if (gen !== genRef.current) {
          engine.stopPlayback();
          return;
        }
        engine.endStream();
        later(() => finishSpeaking(), 60000);
        return;
      } catch {
        if (gen !== genRef.current) return;
        if (started) {
          engine.endStream();
          return;
        }
      }
    }

    // fallback: głos przeglądarki lub symulacja
    setState('speaking');
    if (voiceOnRef.current && ttsSupported()) {
      engine.startTts();
      let gotBoundary = false;
      speakRef.current = speak(text, {
        onWord: (i) => {
          gotBoundary = true;
          if (captionTimer.current) {
            clearInterval(captionTimer.current);
            captionTimer.current = null;
          }
          setRevealed((r) => Math.max(r, i + 1));
          engine.wordBump();
        },
        onEnd: () => finishSpeaking(),
        onError: () => {
          engine.stopTts();
          clearTimers();
          startCaptionTimer();
          later(() => finishSpeaking(), speakMs);
        },
      });
      later(() => {
        if (!gotBoundary) startCaptionTimer();
      }, 700);
      later(() => finishSpeaking(), 30000);
    } else {
      startCaptionTimer();
      later(() => finishSpeaking(), speakMs);
    }
  };

  /** Prawdziwa odpowiedź: pytanie → mózg (chmura/local) → głos Zayry. */
  const respond = async (userText: string) => {
    const gen = ++genRef.current;
    setState('thinking');
    setRevealed(0);
    const prompt = userText.trim();
    if (!prompt) {
      setAskOpen(true);
      showToast(
        getHearingMode() === 'browser'
          ? 'Nie rozpoznałam mowy. Spróbuj ponownie, napisz poniżej albo w ⚙️ → Słuch wybierz Offline.'
          : 'Nie rozpoznałam mowy — mów bliżej mikrofonu albo napisz pytanie poniżej.',
        6000,
      );
      await speakText('Nie dosłyszałam. Powtórz, proszę.', gen);
      return;
    }
    historyRef.current.push({ role: 'user', content: prompt });

    // Głos napędzany strumieniem: syntezuj i odtwarzaj zdania w miarę napływania,
    // żeby Zayra zaczynała mówić, gdy reszta odpowiedzi jeszcze się generuje.
    let started = false;
    let chain: Promise<void> = Promise.resolve();
    let captionAcc = '';
    const brainT0 = Date.now();
    const onSentence = (raw: string) => {
      const s = cleanAnswer(raw);
      if (!s) return;
      if (!perfRef.current.brain) perfRef.current.brain = Date.now() - brainT0;
      captionAcc += (captionAcc ? ' ' : '') + s;
      setCaptionText(captionAcc);
      captionTextRef.current = captionAcc;
      chain = chain.then(async () => {
        if (gen !== genRef.current || !voiceOnRef.current) return;
        try {
          const blob = await synthesize(s, voiceIdRef.current);
          if (gen !== genRef.current) return;
          const buffer = await engine.decodeAudio(blob);
          if (gen !== genRef.current) return;
          if (!started) {
            started = true;
            perfRef.current.voice = Math.max(0, Date.now() - brainT0 - perfRef.current.brain);
            setPerf({
              asr: perfRef.current.asr,
              brain: perfRef.current.brain,
              voice: perfRef.current.voice,
              total: Date.now() - perfRef.current.t0,
            });
            engine.beginStream(() => finishSpeaking());
            setState('speaking');
            startCaptionTimer(Math.max(70, WORD_MS));
          }
          engine.enqueue(buffer);
        } catch {
          /* pojedyncze zdanie nie zsyntezowane — pomiń */
        }
      });
    };

    try {
      const { text, source } = await answer(
        brainRef.current,
        historyRef.current,
        (s) => setLlmProgress(s),
        () => gen !== genRef.current,
        onSentence,
      );
      setLlmProgress(null);
      if (gen !== genRef.current) return;
      if (source === 'local' && brainRef.current.kind === 'auto') {
        showToast('Chmura zajęta — odpowiadam lokalnie. Za chwilę znów mądrzej.', 3200);
      }
      const finalText =
        cleanAnswer(text) || 'Przepraszam, nie mam teraz odpowiedzi. Spróbuj jeszcze raz.';
      historyRef.current.push({ role: 'assistant', content: finalText });
      if (historyRef.current.length > 12) {
        historyRef.current = historyRef.current.slice(-12);
      }
      await chain;
      if (gen !== genRef.current) return;
      if (started) {
        engine.endStream();
        later(() => finishSpeaking(), 60000);
      } else {
        await speakText(finalText, gen);
      }
    } catch (err) {
      setLlmProgress(null);
      if (gen !== genRef.current) return;
      const msg = err instanceof Error ? err.message : 'Mózg jest teraz niedostępny.';
      showToast(msg, 4200);
      await speakText('Przepraszam, mój mózg jest teraz niedostępny. Spróbuj za chwilę.', gen);
    }
  };

  const finishListening = () => {
    listeningRef.current = false;
    clearTimers();
    const handle = sttRef.current;
    sttRef.current = null;
    handle?.stop();
    engine.disableMic();
    setMicLive(false);
    setState('thinking');
    const g = genRef.current;
    perfRef.current = { t0: Date.now(), asr: 0, brain: 0, voice: 0 };

    // Tor offline rozpoznaje mowę dopiero po zatrzymaniu — trzeba poczekać,
    // inaczej Zayra czytała pusty tekst i mówiła „nie dosłyszałam”.
    const immediate = transcriptRef.current.trim();
    if (!handle) {
      later(() => void respond(immediate), 350);
      return;
    }
    let timedOut = false;
    const cap = new Promise<string>((r) =>
      setTimeout(() => {
        timedOut = true;
        r('');
      }, 35000),
    );
    void Promise.race([handle.done, cap]).then((text) => {
      if (genRef.current !== g) return; // użytkownik przerwał
      const final = (text || transcriptRef.current).trim();
      if (!final && timedOut) {
        setLlmProgress(null);
        setState('idle');
        setAskOpen(true);
        showToast(
          'Rozpoznawanie trwało zbyt długo. Spróbuj krótszego pytania albo napisz je poniżej.',
          6000,
        );
        return;
      }
      perfRef.current.asr = Date.now() - perfRef.current.t0;
      setLastHeard(final);
      setLlmProgress(null);
      later(() => void respond(final), 200);
    });
  };

  const beginListening = () => {
    if (getHearingMode() === 'browser' && !sttSupported()) {
      showToast('Ta przeglądarka nie rozpoznaje mowy — przełącz słuch na offline albo napisz.', 5000);
      setAskOpen(true);
      return;
    }
    // ramka podglądu nie przepuszcza mikrofonu — nie próbuj, tylko pokaż jak odblokować
    if (isFramed() && !micPolicyAllowed()) {
      setMicBlocked(true);
      setMicHelp('framed');
      return;
    }
    genRef.current++;
    clearTimers();
    cancelSpeech();
    engine.stopTts();
    engine.stopPlayback();
    setState('listening');
    listeningRef.current = true;
    engine.resetVad();
    setRevealed(0);
    transcriptRef.current = '';
    setHeardText('');
    setHearSeconds(0);
    setHearLevel(0);
    sttRef.current?.abort();
    sttRef.current = null;

    // NAJPIERW zgoda na mikrofon, DOPIERO POTEM rozpoznawanie.
    // Odwrotna kolejność dawała ciche 'not-allowed' i Zayra głuchła.
    void engine.enableMic().then((ok) => {
      setMicLive(ok);
      if (!ok) {
        setState('idle');
        setMicBlocked(true);
        const e = engine.micError;
        if (e === 'NotFoundError' || e === 'OverconstrainedError') setMicHelp('no-device');
        else void diagnoseMic().then(setMicHelp);
        return;
      }
      setMicBlocked(false);
      if (!listeningRef.current) return; // użytkownik już przerwał
      sttRef.current = startHearing({
        onStatus: (s) => setLlmProgress(s),
        onLevel: (v) => setHearLevel(v),
        onInterim: (t) => {
          transcriptRef.current = t;
          setHeardText(t);
        },
        onFinal: (t) => {
          if (t) transcriptRef.current = t;
        },
        onError: (err) => {
          if (err === 'not-allowed' || err === 'service-not-allowed') {
            sttRef.current?.abort();
            sttRef.current = null;
            engine.disableMic();
            setMicLive(false);
            setState('idle');
            setMicBlocked(true);
            setMicHelp(err === 'service-not-allowed' ? 'framed' : 'denied');
            return;
          }
          if (err === 'audio-capture') {
            sttRef.current?.abort();
            sttRef.current = null;
            setState('idle');
            showToast('Mikrofon jest zajęty przez inną aplikację — zamknij ją i spróbuj ponownie.', 5000);
            setAskOpen(true);
            return;
          }
          if (err === 'network' || err === 'language-not-supported') {
            // przeglądarka nie daje rady — przejdź na słuch offline i słuchaj dalej
            sttRef.current?.abort();
            sttRef.current = null;
            setHearingMode('offline');
            showToast('Przełączam na rozpoznawanie offline — pierwsze pytanie potrwa dłużej.', 6000);
            listeningRef.current = false;
            engine.disableMic();
            setMicLive(false);
            setState('idle');
            later(() => beginListening(), 400);
          }
        },
      });
      if (!sttRef.current) {
        setState('idle');
        showToast('Nie udało się uruchomić rozpoznawania mowy — napisz pytanie.', 4500);
        setAskOpen(true);
      }
    });
  };

  /** Awaryjnie: wpisane pytanie trafia do prawdziwego AI i Zayra odpowiada głosem. */
  const askByText = (text: string) => {
    const q = text.trim();
    if (!q) return;
    setAskOpen(false);
    setAskText('');
    listeningRef.current = false;
    genRef.current++;
    clearTimers();
    cancelSpeech();
    sttRef.current?.abort();
    sttRef.current = null;
    engine.stopTts();
    engine.stopPlayback();
    engine.disableMic();
    setMicLive(false);
    setHeardText(q);
    void respond(q);
  };

  const micAction = () => {
    const s = stateRef.current;
    if (s === 'idle' || s === 'speaking') beginListening();
    else if (s === 'listening') finishListening();
  };

  const stop = () => {
    listeningRef.current = false;
    genRef.current++;
    clearTimers();
    cancelSpeech();
    sttRef.current?.abort();
    sttRef.current = null;
    engine.stopTts();
    engine.stopPlayback();
    engine.disableMic();
    setMicLive(false);
    setState('idle');
    setRevealed(0);
  };

  const runDemo = () => {
    genRef.current++;
    clearTimers();
    cancelSpeech();
    engine.stopTts();
    engine.stopPlayback();
    engine.disableMic();
    setMicLive(false);
    setState('listening');
    setRevealed(0);
    later(() => setState('thinking'), 2300);
    later(() => {
      const gen = ++genRef.current;
      void speakText(SENTENCE, gen);
    }, 3500);
  };

  const force = (s: VoiceState) => {
    genRef.current++;
    clearTimers();
    cancelSpeech();
    engine.stopTts();
    engine.stopPlayback();
    if (s !== 'listening') {
      engine.disableMic();
      setMicLive(false);
    }
    setState(s);
    setRevealed(s === 'speaking' ? WORDS.length : 0);
  };

  const toggleTheme = () => setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  const toggleCaptions = () => setCaptions((c) => !c);
  const toggleVoice = () => {
    const nv = !voiceOnRef.current;
    setVoiceOn(nv);
    if (!nv && stateRef.current === 'speaking') {
      genRef.current++;
      clearTimers();
      cancelSpeech();
      engine.stopTts();
      engine.stopPlayback();
      startCaptionTimer();
      const remaining = Math.max(600, (WORDS.length - revealedRef.current) * WORD_MS + 400);
      later(() => finishSpeaking(), remaining);
    }
  };

  const actionsRef = useRef({ micAction, stop, toggleTheme, toggleCaptions, toggleVoice, finishListening });
  actionsRef.current = { micAction, stop, toggleTheme, toggleCaptions, toggleVoice, finishListening };

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('zayra-theme', theme);
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', theme === 'dark' ? '#131417' : '#f6f5f1');
  }, [theme]);

  useEffect(() => {
    localStorage.setItem('zayra-captions', captions ? 'on' : 'off');
  }, [captions]);
  useEffect(() => {
    localStorage.setItem('zayra-voice', voiceOn ? 'on' : 'off');
  }, [voiceOn]);
  useEffect(() => {
    localStorage.setItem('zayra-voice-id', voiceId);
    clearSessionCache();
  }, [voiceId]);

  // licznik nagrywania — wspólny dla obu torów słuchu
  useEffect(() => {
    if (state !== 'listening') return;
    const t0 = Date.now();
    setHearSeconds(0);
    const id = setInterval(() => setHearSeconds((Date.now() - t0) / 1000), 200);
    return () => clearInterval(id);
  }, [state]);

  // sprawdź mikrofon bez pytania o zgodę — pokaż przycisk odblokowania, gdy trzeba
  useEffect(() => {
    void diagnoseMic().then((s) => {
      if (s === 'framed' || s === 'denied' || s === 'no-device') setMicBlocked(true);
    });
  }, []);

  // cache sesji ONNX (przyspieszenie) + auto-wczytanie głosu + profil głosu
  useEffect(() => {
    void (async () => {
      // cache sesji ONNX to tylko optymalizacja — nie może blokować głosu
      try {
        await enableSessionCache();
      } catch {
        /* trudno, głos wczyta się i tak */
      }
      void cleanupTurbo();
      const ok = await tryLoadPublishedVoice();
      if (ok) {
        const saved = localStorage.getItem('zayra-voice-id');
        if (!saved || saved === CUSTOM_SLOT) setVoiceId(CUSTOM_SLOT);
        await applyVoiceProfile(profileRef.current);
        // rozgrzej Piper w tle na WŁASNYM głosie (ref bywa jeszcze nieaktualny)
        void synthesize('Cześć.', CUSTOM_SLOT).catch(() => {
          /* rozgrzewka jest opcjonalna */
        });
      } else if (voiceIdRef.current === CUSTOM_SLOT) {
        // pamięć przeglądarki nie pozwala zapisać klonu — mów zapasowym, nie milcz
        setVoiceId('pl_PL-gosia-medium');
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    localStorage.setItem('zayra-profile', profile.id);
    void applyVoiceProfile(profile);
  }, [profile]);

  // preload lokalnego mózgu w tle (fallback offline); chmura nie wymaga pobierania
  useEffect(() => {
    localStorage.setItem('zayra-brain', brain.id);
    // Pobieraj z wyprzedzeniem TYLKO gdy użytkownik wybrał lokalny mózg.
    // Przy Auto ładowanie 1,1 GB w tle dławiło sieć i procesor.
    const local = brain.kind === 'local' ? localModelFor(brain) : null;
    if (local && hasWebGPU()) {
      void loadModel(local, (p) => {
        setLlmProgress(p < 1 ? `Pobieram lokalny mózg… ${Math.round(p * 100)}%` : null);
      }).catch(() => setLlmProgress(null));
    }
  }, [brain]);

  useEffect(() => {
    engine.onListeningEnd = () => actionsRef.current.finishListening();
    window.speechSynthesis?.getVoices();
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) {
        if (e.key === 'Escape') el.blur();
        return;
      }
      const a = actionsRef.current;
      if (e.code === 'Space') {
        e.preventDefault();
        a.micAction();
      } else if (e.key === 't' || e.key === 'T') a.toggleTheme();
      else if (e.key === 'c' || e.key === 'C') a.toggleCaptions();
      else if (e.key === 'm' || e.key === 'M') a.toggleVoice();
      else if (e.key === 'i' || e.key === 'I') setIslandMode((v) => !v);
      else if (e.key === 'p' || e.key === 'P') setAskOpen(true);
      else if (e.key === 'Escape') {
        if (askOpenRef.current) setAskOpen(false);
        else a.stop();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      engine.onListeningEnd = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(
    () => () => {
      clearTimers();
      cancelSpeech();
      sttRef.current?.abort();
      engine.dispose();
      window.speechSynthesis?.cancel();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const active = state !== 'idle';

  return (
    <div className="flex h-dvh flex-col overflow-hidden">
      {islandMode ? (
        <div className="relative h-full w-full">
          <div
            className="pointer-events-none absolute inset-0"
            style={{ background: 'radial-gradient(120% 80% at 50% -10%, var(--accent-soft), transparent 60%)' }}
          />
          <FloatingIsland
            state={state}
            theme={theme}
            engine={engine}
            onExpand={() => setIslandMode(false)}
            onTalk={micAction}
          />
          <div className="absolute inset-x-0 bottom-10 flex flex-col items-center gap-1.5 px-6 text-center">
            <p className="font-display text-[22px] italic text-ink">Zayra działa w tle</p>
            <p className="max-w-xs text-[12.5px] leading-snug text-dim">
              Kliknij wyspę, aby otworzyć · przytrzymaj, żeby mówić · przeciągnij, by przesunąć
            </p>
          </div>
        </div>
      ) : (
        <>
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: -12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -12 }}
            className="fixed top-6 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border border-line bg-surface px-4 py-2 text-[12.5px] font-semibold text-ink shadow-lg shadow-black/10"
          >
            <Info size={15} className="text-accent" />
            {toast}
          </motion.div>
        )}
      </AnimatePresence>

      <header className="flex items-center justify-between px-6 py-5 sm:px-8">
        <div className="flex items-center gap-2.5">
          <h1 className="font-display text-[27px] leading-none tracking-tight italic">Zayra</h1>
          <span
            className={`h-1.5 w-1.5 rounded-full transition-colors duration-500 ${
              active
                ? micLive
                  ? 'bg-accent'
                  : 'animate-[breathe_1.8s_ease-in-out_infinite] bg-accent'
                : 'bg-dim/40'
            }`}
          />
        </div>
        <div className="flex items-center gap-2">
          <VoiceSettings
            voiceId={voiceId}
            onVoiceChange={setVoiceId}
            profile={profile}
            onProfileChange={setProfile}
            brain={brain}
            onBrainChange={setBrain}
          />
          <IconButton label="Zminimalizuj do wyspy" onClick={() => setIslandMode(true)}>
            <Minimize2 size={18} />
          </IconButton>
          <IconButton
            label={voiceOn ? 'Wycisz głos Zayry' : 'Włącz głos Zayry'}
            active={voiceOn}
            onClick={toggleVoice}
          >
            {voiceOn ? <Volume2 size={18} /> : <VolumeX size={18} />}
          </IconButton>
          <IconButton label={theme === 'dark' ? 'Jasny motyw' : 'Ciemny motyw'} onClick={toggleTheme}>
            <AnimatePresence mode="wait" initial={false}>
              <motion.span
                key={theme}
                initial={{ opacity: 0, rotate: -60, scale: 0.6 }}
                animate={{ opacity: 1, rotate: 0, scale: 1 }}
                exit={{ opacity: 0, rotate: 60, scale: 0.6 }}
                transition={{ duration: 0.22 }}
                className="grid place-items-center"
              >
                {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
              </motion.span>
            </AnimatePresence>
          </IconButton>
          <HelpMenu />
        </div>
      </header>

      <main className="flex min-h-0 flex-1 items-center px-6">
        <div className="mx-auto h-[clamp(180px,36vh,320px)] w-full max-w-[860px]">
          <Stage state={state} theme={theme} engine={engine} />
        </div>
      </main>

      <footer className="relative flex flex-col items-center gap-5 px-6 pb-7">
        <StatusPill state={state} />

        <div
          aria-live="polite"
          className="flex min-h-6 w-full max-w-xl flex-col items-center justify-center gap-1 text-center text-[13.5px] leading-snug font-medium text-dim"
        >
          {captions && state === 'listening' && (
            <div className="w-full">
              <div className="mb-1.5 flex items-center justify-center gap-2 text-[10.5px] font-semibold text-dim">
                <span className="relative flex size-2">
                  <span className="absolute inline-flex size-full animate-ping rounded-full bg-accent opacity-60" />
                  <span className="relative inline-flex size-2 rounded-full bg-accent" />
                </span>
                Nagrywam {hearSeconds.toFixed(1)} s
                <span className="h-1 w-16 overflow-hidden rounded-full bg-surface2">
                  <span
                    className="block h-full rounded-full bg-accent transition-all duration-100"
                    style={{ width: `${Math.min(100, Math.round(hearLevel * 100))}%` }}
                  />
                </span>
              </div>
              <p className="text-ink/80">
                {heardText || 'Mów — rozpoznany tekst pojawi się tutaj'}
              </p>
            </div>
          )}
          {captions && state === 'thinking' && (
            <div className="w-full">
              <p className="flex items-center justify-center gap-2">
                <Loader2 size={13} className="animate-spin text-accent" />
                {llmProgress ?? 'Myślę…'}
              </p>
              {lastHeard && (
                <p className="mt-1 text-[12px] text-dim">
                  Usłyszałam: <span className="text-ink/80">„{lastHeard}”</span>
                </p>
              )}
            </div>
          )}
          {captions && state === 'speaking' && lastHeard && (
            <button
              onClick={() => {
                setAskText(lastHeard);
                setAskOpen(true);
              }}
              className="cursor-pointer text-[11px] font-medium text-dim transition-colors hover:text-accent"
            >
              Usłyszałam: „{lastHeard}” — kliknij, by poprawić
            </button>
          )}
          {captions && state === 'speaking' && (
            <p>
              {captionText
                .split(/\s+/)
                .filter(Boolean)
                .map((word, i) => (
                  <span
                    key={i}
                    className={`mr-[0.32em] inline-block transition-all duration-300 ${
                      i < revealed ? 'translate-y-0 opacity-100' : 'translate-y-1 opacity-0'
                    }`}
                  >
                    {word}
                  </span>
                ))}
            </p>
          )}
        </div>

        <AnimatePresence>
          {askOpen && (
            <motion.form
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.18 }}
              onSubmit={(e) => {
                e.preventDefault();
                askByText(askText);
              }}
              className="flex w-full max-w-md items-center gap-2 rounded-full border border-line bg-surface py-1.5 pr-1.5 pl-4 shadow-sm"
            >
              <input
                autoFocus
                value={askText}
                onChange={(e) => setAskText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setAskOpen(false);
                }}
                placeholder="Napisz, co chcesz powiedzieć Zayrze…"
                className="min-w-0 flex-1 bg-transparent text-[13px] font-medium text-ink outline-none placeholder:text-dim"
              />
              <button
                type="submit"
                disabled={!askText.trim()}
                aria-label="Wyślij pytanie"
                className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-full bg-accent text-white transition-opacity disabled:opacity-40"
              >
                <Send size={14} />
              </button>
            </motion.form>
          )}
        </AnimatePresence>

        <div className="flex items-center gap-4">
          <IconButton label="Napisy na żywo" active={captions} onClick={toggleCaptions}>
            <Captions size={18} />
          </IconButton>
          <MicButton state={state} onClick={micAction} />
          <IconButton label="Zatrzymaj" onClick={stop} disabled={!active}>
            <Square size={15} />
          </IconButton>
          <IconButton
            label="Napisz pytanie (P)"
            active={askOpen}
            onClick={() => setAskOpen((v) => !v)}
          >
            <Keyboard size={17} />
          </IconButton>
        </div>

        {micBlocked && (
          <button
            onClick={() => void diagnoseMic().then(setMicHelp)}
            className="flex cursor-pointer items-center gap-1.5 rounded-full border border-line px-3 py-1 text-[11.5px] font-semibold text-dim transition-colors hover:border-accent/40 hover:text-accent"
          >
            <ExternalLink size={12} />
            Odblokuj mikrofon
          </button>
        )}

        <div className="absolute bottom-7 left-6 hidden lg:block">
          <LabPanel state={state} onForce={force} onDemo={runDemo} />
        </div>

        {micHelp && (
          <MicUnlock
            state={micHelp}
            onClose={() => setMicHelp(null)}
            onReady={() => {
              setMicHelp(null);
              setMicBlocked(false);
              beginListening();
            }}
          />
        )}
      </footer>
        </>
      )}
    </div>
  );
}
