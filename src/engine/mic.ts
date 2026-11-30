/** Diagnostyka i odblokowywanie mikrofonu. */

export type MicState =
  | 'ok'
  | 'framed'
  | 'denied'
  | 'prompt'
  | 'no-device'
  | 'insecure'
  | 'unsupported'
  | 'unknown';

/** Czy aplikacja działa w ramce (podgląd Arena). */
export const isFramed = (): boolean => {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
};

/** Czy ramka w ogóle przepuszcza mikrofon (Permissions Policy). */
export const micPolicyAllowed = (): boolean => {
  const d = document as unknown as {
    permissionsPolicy?: { allowsFeature?: (f: string) => boolean };
    featurePolicy?: { allowsFeature?: (f: string) => boolean };
  };
  const policy = d.permissionsPolicy ?? d.featurePolicy;
  if (policy?.allowsFeature) {
    try {
      return policy.allowsFeature('microphone');
    } catch {
      /* stare przeglądarki */
    }
  }
  return true; // nie umiemy sprawdzić — zakładamy, że wolno
};

export const micPermission = async (): Promise<PermissionState | 'unknown'> => {
  try {
    const s = await navigator.permissions.query({ name: 'microphone' as PermissionName });
    return s.state;
  } catch {
    return 'unknown';
  }
};

/** Rozpoznaje powód, dla którego mikrofon nie działa (bez pytania o zgodę). */
export async function diagnoseMic(): Promise<MicState> {
  if (typeof window === 'undefined') return 'unknown';
  if (!window.isSecureContext) return 'insecure';
  if (!navigator.mediaDevices?.getUserMedia) return 'unsupported';
  if (isFramed() && !micPolicyAllowed()) return 'framed';
  const p = await micPermission();
  // w ramce „denied” prawie zawsze oznacza politykę podglądu, nie decyzję użytkownika
  if (p === 'denied') return isFramed() ? 'framed' : 'denied';
  if (p === 'granted') return 'ok';
  return 'prompt';
}

/** Prosi o zgodę na mikrofon — wywoływać wyłącznie z kliknięcia użytkownika. */
export async function requestMic(): Promise<MicState> {
  if (!navigator.mediaDevices?.getUserMedia) return 'unsupported';
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    s.getTracks().forEach((t) => t.stop());
    return 'ok';
  } catch (e) {
    const n = e instanceof Error ? e.name : '';
    if (n === 'NotFoundError' || n === 'OverconstrainedError' || n === 'DevicesNotFoundError')
      return 'no-device';
    if (n === 'NotAllowedError' || n === 'SecurityError' || n === 'PermissionDeniedError')
      return isFramed() ? 'framed' : 'denied';
    return 'unknown';
  }
}

/** Stały, publiczny adres Zayry (GitHub Pages) — zwykła karta, mikrofon działa. */
export const PUBLIC_URL = 'https://rejson59.github.io/Zayra-ai-asistant/';

/** Z podglądu prowadzimy na adres publiczny, bo podglądu nie da się otworzyć osobno. */
export const appUrl = (): string => (isFramed() ? PUBLIC_URL : window.location.href);

/** Otwiera Zayrę jako pełną kartę — tam mikrofon działa normalnie. */
export const openTopLevel = (): boolean => {
  const w = window.open(appUrl(), '_blank', 'noopener,noreferrer');
  return !!w;
};

export const copyAppUrl = async (): Promise<boolean> => {
  try {
    await navigator.clipboard.writeText(appUrl());
    return true;
  } catch {
    return false;
  }
};
