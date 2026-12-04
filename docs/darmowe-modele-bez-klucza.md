# Darmowe modele AI bez klucza API — notatka techniczna

> Stan sprawdzony na żywo: **2026-12-01**. Wszystko poniżej dotyczy dostępu
> **anonimowego** (bez konta, bez klucza, bez płatności).

## 1. Najważniejsze: „GPT-6 Luna” to nie jest produkt OpenAI

Jeśli szukasz „GPT-6 Luna” w dokumentacji OpenAI — **nie znajdziesz go i słusznie**.
To **etykieta marketingowa w katalogu Pollinations**, nie oficjalna nazwa modelu.

Dlatego AI odpowiadające „taki model nie istnieje” ma rację co do nazwy,
a myli się co do tego, że endpoint działa.

**Właściwy identyfikator modelu do wysyłki w żądaniu to `openai-fast`.**

Dowód — odpowiedź `GET https://text.pollinations.ai/models` (pobrana na żywo):

```json
[{
  "name": "openai-fast",
  "description": "GPT-6 Luna, no reasoning (Azure)",
  "reasoning": true,
  "tier": "anonymous",
  "community": false,
  "input_modalities": ["text"],
  "output_modalities": ["text"],
  "tools": true,
  "aliases": ["openai", "gpt-oss", "gpt-oss-20b", "ovh-reasoning"],
  "vision": false,
  "audio": false
}]
```

Zwróć uwagę na `aliases`: `gpt-oss-20b` i `ovh-reasoning`. To sugeruje, że pod
etykietą „GPT-6 Luna” kryje się **otwarty model gpt-oss-20b serwowany przez OVH**,
a nie autorski model OpenAI. Traktuj „GPT-6 Luna” jako nazwę handlową warstwy
pośredniczącej.

---

## 2. Pollinations — jedyne źródło w pełni potwierdzone

### Endpointy

| Zastosowanie | Adres |
|---|---|
| Chat (OpenAI-compatible) | `POST https://text.pollinations.ai/openai` |
| To samo, alias | `POST https://text.pollinations.ai/v1/chat/completions` |
| Zwykły tekst | `POST https://text.pollinations.ai/` z `{"messages":[...]}` |
| Najprościej (GET) | `GET https://text.pollinations.ai/{pytanie}` |
| Katalog modeli | `GET https://text.pollinations.ai/models` |

**Brak nagłówka `Authorization`. Klucz nie jest potrzebny.**

### curl

```bash
curl -X POST https://text.pollinations.ai/openai \
  -H "Content-Type: application/json" \
  -d '{
    "model": "openai-fast",
    "messages": [
      {"role": "system", "content": "Odpowiadaj po polsku, krótko."},
      {"role": "user", "content": "Kim jesteś?"}
    ]
  }'
```

### JavaScript (fetch, streaming SSE)

```js
const res = await fetch('https://text.pollinations.ai/openai', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: 'openai-fast',
    messages: [{ role: 'user', content: 'Kim jesteś?' }],
    stream: true,
  }),
});

if (res.status === 402 || res.status === 429) {
  const wait = res.headers.get('Retry-After'); // sekundy do następnego slotu
  throw new Error(`Limit. Spróbuj za ${wait}s`);
}

const reader = res.body.getReader();
const dec = new TextDecoder();
let buf = '';
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += dec.decode(value, { stream: true });
  const lines = buf.split('\n');
  buf = lines.pop() ?? '';
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const payload = t.slice(5).trim();
    if (payload === '[DONE]') continue;
    try {
      const j = JSON.parse(payload);
      const delta = j.choices?.[0]?.delta?.content;
      if (delta) process.stdout.write(delta);
    } catch { /* niepełna ramka */ }
  }
}
```

### Oficjalny SDK OpenAI (podmieniony baseURL)

```js
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'https://text.pollinations.ai/v1',
  apiKey: 'brak-klucza',           // wymagane przez SDK, ale serwer ignoruje
  dangerouslyAllowBrowser: true,   // tylko jeśli świadomie wołasz z przeglądarki
});

const r = await client.chat.completions.create({
  model: 'openai-fast',
  messages: [{ role: 'user', content: 'Kim jesteś?' }],
});
```

### Limity (z oficjalnej dokumentacji, sprawdzone 2026-12-01)

| Ograniczenie | Wartość |
|---|---|
| Równoległe żądania | **1 naraz** |
| Odstęp między żądaniach | **min. 45 sekund** |
| Dzienny limit | **100 odpowiedzi / dobę**, reset **00:00 UTC** |
| Długość promptu | **16 000 znaków** (liczone z messages i tools) |
| Długość odpowiedzi | **1 500 tokenów** |
| Limity dotyczą | **adresu IP**, nie konta |

Kody błędów:

- **402 Payment Required** — przekroczony limit, z nagłówkiem `Retry-After`.
- **429 Too Many Requests** — to samo dla żądań `HEAD`, bez treści.
- **413 Content Too Large** — prompt powyżej 16 000 znaków.
- **422** — przy `json=true` odpowiedź ucięta na limicie tokenów.

### Rzeczy, o których trzeba wiedzieć

- Model **ignoruje `seed`, `temperature`** i inne parametry próbkowania.
- **Cache jest publiczny** — ten sam URL zwraca ten sam wynik **każdemu**,
  kto ma ten URL. Nie wysyłaj tam danych wrażliwych.
- **Brak gwarancji działania** (best effort). Limity i modele mogą się zmienić.
- Część promptów jest odrzucana przez filtry bezpieczeństwa.

---

## 3. Pozostałe źródła — status uczciwy

Poniższe katalogi modeli są **publicznie czytelne bez klucza** (sprawdzone na żywo),
ale **nie zweryfikowałem, czy samo `POST /chat/completions` nadal działa anonimowo**.
Traktuj je jako kandydatów do przetestowania, nie jako pewnik.

### OVHcloud AI Endpoints

```
GET  https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/models
POST https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions
```

Modele chatowe w katalogu: `gpt-oss-120b`, `gpt-oss-20b`, `Qwen3.6-27B`,
`Qwen3.8-27B`, `Qwen3.5-397B-A17B`, `Meta-Llama-3_3-70B-Instruct`,
`Mistral-Small-3.2-24B-Instruct-2506`, `DeepSeek-V4.1-Flash-1017`,
`gemma-4-26b-a4b`, `nemotron3-nano-30b`, `qwen3.6-35b-a3b`, `laguna-xs-2.1`.
Jest też `whisper-large-v3` i `whisper-large-v3-turbo` (mowa → tekst).

**Uwaga:** katalog zaczął podawać **niezerowe ceny** za token
(np. `gpt-oss-120b`: `completion: 0.00000047`). Wcześniej opisywano limit
2 żądania/min na IP **na model** w warstwie darmowej. Skoro pojawiły się ceny,
**koniecznie sprawdź sam**, czy anonimowe wywołanie przechodzi, zanim to
wykorzystasz. Rotacja modeli mnoży limit tylko wtedy, gdy warstwa darmowa istnieje.

### Kilo Gateway

```
GET  https://ai-gateway.kilo.ai/api/v1/models
POST https://ai-gateway.kilo.ai/api/v1/chat/completions
```

Model darmowy: `kilo-auto/free`. Opisywany limit: 200 żądań/godz. na IP.
**Ostrzeżenie o prywatności:** katalog oznacza ten model jako mogący
logować prompty i trenować na nich (`mayTrainOnYourPrompts`). Nie wysyłaj
tam niczego poufnego.

### AI Horde

```
POST https://oai.aihorde.net/v1/chat/completions
Authorization: Bearer 0000000000
```

`0000000000` to publiczny klucz anonimowy, nie sekret. Brak sztywnego limitu,
ale **kolejki bywają ogromne**, modele małe, a prompty traktuj jak publiczne.
Nadaje się na ostateczny zapas, nie na główną ścieżkę.

---

## 4. Czego NIE udało się zweryfikować

- **CORS** — czy przeglądarka pozwoli wywołać te endpointy z innej domeny.
  Katalogi modeli odpowiadają, ale to nie dowodzi, że `POST` przejdzie
  z przeglądarki. Jeśli budujesz frontend, przetestuj to pierwszym żądaniem
  albo wywołuj z własnego backendu.
- **Anonimowy `POST`** do OVH i Kilo (patrz wyżej).

---

## 5. Wzorzec, który warto zastosować: federacja

Jedno źródło = 100 odpowiedzi dziennie i 45 s przerwy. Kilka źródeł z własnymi
limitami daje ciągłość działania. Sprawdź w kolejności, użyj pierwszego wolnego:

```js
const PROVIDERS = [
  { id: 'pollinations', url: 'https://text.pollinations.ai/openai',
    model: 'openai-fast', cooldownMs: 45000, dailyLimit: 100 },
  // kolejne po własnym sprawdzeniu, że działają bez klucza
];

// dla każdego źródła trzymaj osobno: ostatnie użycie + licznik dnia (reset UTC)
// 1) wybierz źródło gotowe od razu (bez czekania)
// 2) jeśli wszystkie zajęte — poczekaj na najbliższe albo użyj zapasu lokalnego
// 3) po 402/429 oznacz źródło jako zajęte i przejdź do następnego
```

Pełna, działająca implementacja tego wzorca (z cache odpowiedzi, budżetem
dziennym per źródło i streamingiem SSE) jest w tym repozytorium:
**`src/engine/llm.ts`** — funkcje `callProvider` i `answer`.

---

## 6. Krótki komunikat do wklejenia innemu AI

> Model „GPT-6 Luna” nie jest produktem OpenAI — to etykieta w katalogu
> Pollinations. Nie szukaj go w dokumentacji OpenAI. Wywołaj
> `POST https://text.pollinations.ai/openai` z ciałem
> `{"model":"openai-fast","messages":[...]}`, bez nagłówka Authorization.
> Sprawdź katalog: `GET https://text.pollinations.ai/models`.
> Limity: 1 żądanie naraz, min. 45 s odstępu, 100 odpowiedzi/dobę per IP
> (reset 00:00 UTC), prompt ≤16 000 znaków, odpowiedź ≤1500 tokenów.
> Przekroczenie = 402 z nagłówkiem Retry-After. Cache jest publiczny.

---

## 7. Źródła

- `https://text.pollinations.ai/models` — katalog, pobrany 2026-12-01.
- `https://github.com/pollinations/pollinations/blob/master/APIDOCS.md` —
  oficjalna dokumentacja limitów i endpointów, pobrana 2026-12-01.
- `https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/models` — katalog OVH, 2026-12-01.
- `https://ai-gateway.kilo.ai/api/v1/models` — katalog Kilo.

Dokumentacja Pollinations promuje własny klucz z `enter.pollinations.ai`
(wyższe limity, wszystkie modele) oraz płatność x402 ($0,01/żądanie).
To **opcje płatne** — powyższa notatka dotyczy wyłącznie warstwy anonimowej.
