/**
 * Traducción gratuita y rápida con caché en memoria, timeouts y detección de idioma.
 *
 * - Usa los endpoints públicos de Google (`clients5.google.com`, fallback `translate.googleapis.com`)
 *   y MyMemory como último respaldo.
 * - Agrupa líneas en bloques y deduplica textos repetidos para reducir llamadas de red.
 * - Respeta el idioma de origen elegido por el usuario (`from`), usando detección automática
 *   únicamente cuando `from === 'auto'`.
 */

export type Lang =
  | 'es'
  | 'en'
  | 'fr'
  | 'de'
  | 'it'
  | 'pt'
  | 'nl'
  | 'pl'
  | 'ru'
  | 'zh'
  | 'ja'
  | 'ko'
  | 'ar'
  | 'tr';

const LANG_LIST: Lang[] = ['es', 'en', 'fr', 'de', 'it', 'pt', 'nl', 'pl', 'ru', 'zh', 'ja', 'ko', 'ar', 'tr'];
const LANG_CODES = new Set<string>(LANG_LIST);

const GOOGLE_URL = 'https://clients5.google.com/translate_a/t?client=dict-chrome-ex';
const GOOGLE_SINGLE_URL = 'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t';
const MYMEMORY_URL = 'https://api.mymemory.translated.net/get';
const MAX_CHUNK = 1800;
const MAX_CONCURRENT = 8;
const REQUEST_TIMEOUT_MS = 10000;
const MAX_CACHE_ENTRIES = 2000;
const LETTER_RE = /\p{L}/u;
const URL_OR_HANDLE_RE = /(?:https?:\/\/\S+|www\.\S+|\b[\p{L}\d.-]+\.(?:com|net|org|io|app|gov|edu)\b|@\w+)/giu;

/* ------------------------------------------------------------------ */
/* Caché en memoria                                                    */
/* ------------------------------------------------------------------ */

const translationCache = new Map<string, string>();

function cacheKey(text: string, from: string | null, to: Lang): string {
  return `${from ?? 'auto'}|${to}|${text}`;
}

function cacheGet(text: string, from: string | null, to: Lang): string | undefined {
  return translationCache.get(cacheKey(text, from, to));
}

function cacheSet(text: string, from: string | null, to: Lang, value: string): void {
  if (translationCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = translationCache.keys().next().value;
    if (firstKey !== undefined) translationCache.delete(firstKey);
  }
  translationCache.set(cacheKey(text, from, to), value);
}

/** Limpia la caché en memoria (útil para pruebas). */
export function clearTranslationCache(): void {
  translationCache.clear();
}

/* ------------------------------------------------------------------ */
/* Concurrencia y timeout                                              */
/* ------------------------------------------------------------------ */

let activeRequests = 0;
const waiters: (() => void)[] = [];

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeRequests >= MAX_CONCURRENT) {
    await new Promise<void>((resolve) => waiters.push(resolve));
  }
  activeRequests += 1;
  try {
    return await fn();
  } finally {
    activeRequests -= 1;
    const next = waiters.shift();
    if (next) next();
  }
}

function fetchWithTimeout(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

/* ------------------------------------------------------------------ */
/* Detección de idioma (rápida, sin red)                               */
/* ------------------------------------------------------------------ */

const ES_WORDS = new Set(
  `el la los las un una unos unas de del que y en es son por para con sin se su sus al lo
   como mas pero este esta estos estas entre cuando donde muy tambien sobre hasta desde le les
   nos hay fue ser segun cada otro otra durante mediante puede pueden debe deben figura tabla
   seccion ejemplo paginas proyecto estado resultados titulo subtitulo informe valores medidos
   sistema descripcion general procedimiento medicion detalle siguiente contenido resumen
   introduccion conclusion metodo metodos capitulo apendice nota notas fuente total`
    .split(/\s+/)
    .filter(Boolean)
);

const EN_WORDS = new Set(
  `the and of to in is are was were for with on at by from this that these those as be been has
   have had will would can could should not or it its their there which when where how all more
   also between into than then out about over after before under above page pages figure table
   section example report title results system overview values measured description procedure
   following detail status project data summary introduction conclusion method methods chapter
   appendix notes source total`
    .split(/\s+/)
    .filter(Boolean)
);

function normalizeWord(word: string): string {
  return word.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/** Devuelve 'es' o 'en' si está claro; null si no se puede decidir. */
export function detectLanguage(text: string): Lang | null {
  const lower = text.toLowerCase();
  const words = lower.split(/[^a-zà-öø-ÿ]+/).filter(Boolean);
  let es = 0;
  let en = 0;
  for (const word of words) {
    const w = normalizeWord(word);
    if (ES_WORDS.has(w)) es += 1;
    if (EN_WORDS.has(w)) en += 1;
  }
  // Acentos y signos propios del español son una señal fuerte.
  if (/[áéíóúñü¿¡]/i.test(text)) es += 2;

  if (es === 0 && en === 0) return null;
  if (es > en) return 'es';
  if (en > es) return 'en';
  return null;
}

/* ------------------------------------------------------------------ */
/* Protección de URLs y usuarios                                       */
/* ------------------------------------------------------------------ */

function protectTokens(text: string): { masked: string; restore: (translated: string) => string } {
  const tokens: string[] = [];
  const masked = text.replace(URL_OR_HANDLE_RE, (match) => {
    const id = tokens.length;
    tokens.push(match);
    return `[[TK${id}]]`;
  });
  return {
    masked,
    restore: (translated: string) =>
      translated.replace(/\[\[\s*TK\s*(\d+)\s*\]\]/gi, (m, idx: string) => tokens[Number(idx)] ?? m),
  };
}

/* ------------------------------------------------------------------ */
/* Peticiones                                                          */
/* ------------------------------------------------------------------ */

interface GoogleReply {
  text: string;
  detected: Lang | null;
}

function normalizeLang(value: unknown): Lang | null {
  return typeof value === 'string' && LANG_CODES.has(value) ? (value as Lang) : null;
}

function parseGoogleReply(data: unknown): GoogleReply | null {
  if (!Array.isArray(data) || !data.length) return null;
  const first: unknown = data[0];

  // Formato clients5: [["texto traducido","en"]]
  if (Array.isArray(first) && typeof first[0] === 'string') {
    return { text: first[0], detected: normalizeLang(first[1]) };
  }
  // Formato gtx: [[["texto","original",...], ...], null, "en"]
  if (Array.isArray(first) && Array.isArray(first[0])) {
    const text = (first as unknown[][])
      .map((segment) => (Array.isArray(segment) && typeof segment[0] === 'string' ? segment[0] : ''))
      .join('');
    return { text, detected: normalizeLang(data[2]) };
  }
  // Formato plano: ["texto","en"]
  if (typeof first === 'string') {
    return { text: first, detected: normalizeLang(data[1]) };
  }
  return null;
}

async function requestGoogle(text: string, from: string | 'auto', to: Lang): Promise<GoogleReply> {
  const url = `${GOOGLE_URL}&sl=${encodeURIComponent(from)}&tl=${encodeURIComponent(to)}&q=${encodeURIComponent(text)}`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) throw new Error(`Traducción HTTP ${res.status}`);
  const reply = parseGoogleReply(await res.json());
  if (!reply) throw new Error('Respuesta de traducción no reconocida');
  return reply;
}

async function requestGoogleSingle(text: string, from: string | 'auto', to: Lang): Promise<GoogleReply> {
  const url = `${GOOGLE_SINGLE_URL}&sl=${encodeURIComponent(from)}&tl=${encodeURIComponent(to)}&q=${encodeURIComponent(text)}`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) throw new Error(`Traducción HTTP ${res.status}`);
  const reply = parseGoogleReply(await res.json());
  if (!reply) throw new Error('Respuesta de traducción no reconocida');
  return reply;
}

async function requestMyMemory(text: string, from: string, to: Lang): Promise<string> {
  const url = `${MYMEMORY_URL}?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(from)}|${encodeURIComponent(to)}`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) throw new Error(`Traducción HTTP ${res.status}`);
  const data = (await res.json()) as { responseData?: { translatedText?: string } };
  return data.responseData?.translatedText ?? '';
}

function looksLikeError(text: string): boolean {
  return /MYMEMORY WARNING|PLEASE SELECT TWO DISTINCT|QUERY LENGTH LIMIT|INVALID LANGUAGE PAIR|NO QUERY SPECIFIED/i.test(
    text
  );
}

/**
 * Evita traducir celdas que en realidad son unidades, códigos o letras sueltas
 * (p. ej. "C" → "do", "kPa", "A-102"), que Google traduce sin sentido.
 */
function isTranslatable(text: string): boolean {
  const letters = Array.from(text.matchAll(/\p{L}/gu)).length;
  if (letters < 2) return false;
  if (!text.includes(' ') && text.length <= 3) return false;
  return true;
}

function normalizeTarget(to: string): Lang {
  return LANG_CODES.has(to) ? (to as Lang) : 'es';
}

function normalizeSource(from?: string): Lang | null {
  if (!from || from === 'auto') return null;
  return LANG_CODES.has(from) ? (from as Lang) : null;
}

async function translateOne(text: string, from: string | null, to: Lang): Promise<string> {
  const cached = cacheGet(text, from, to);
  if (cached !== undefined) return cached;

  const { masked, restore } = protectTokens(text);
  const store = (raw: string): string => {
    const clean = restore(raw).trim();
    if (clean && !looksLikeError(clean)) {
      cacheSet(text, from, to, clean);
      return clean;
    }
    return text;
  };

  try {
    const reply = await withSlot(() => requestGoogle(masked, from ?? 'auto', to));
    if (from === null && reply.detected === to) {
      cacheSet(text, from, to, text);
      return text;
    }
    const result = store(reply.text);
    if (result !== text || reply.text.trim()) return result;
  } catch {
    // Se intenta con los respaldos.
  }
  try {
    const reply = await withSlot(() => requestGoogleSingle(masked, from ?? 'auto', to));
    if (from === null && reply.detected === to) {
      cacheSet(text, from, to, text);
      return text;
    }
    const result = store(reply.text);
    if (result !== text || reply.text.trim()) return result;
  } catch {
    // Se intenta con MyMemory.
  }
  try {
    const source: string = from ?? (to === 'es' ? 'en' : 'es');
    const translated = await withSlot(() => requestMyMemory(masked, source, to));
    return store(translated);
  } catch {
    // Sin traducción: se conserva el original.
  }
  return text;
}

/* ------------------------------------------------------------------ */
/* API pública                                                         */
/* ------------------------------------------------------------------ */

interface PendingLine {
  indices: number[];
  text: string;
  from: string | null;
}

function chunkLines(items: PendingLine[], maxLength: number): PendingLine[][] {
  const chunks: PendingLine[][] = [];
  let current: PendingLine[] = [];
  let length = 0;
  for (const item of items) {
    const add = item.text.length + 1;
    if (current.length && length + add > maxLength) {
      chunks.push(current);
      current = [];
      length = 0;
    }
    current.push(item);
    length += add;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

async function translateBlock(block: PendingLine[], from: string | null, to: Lang): Promise<string[]> {
  if (block.length === 1) {
    return [await translateOne(block[0].text, from, to)];
  }
  try {
    const protectedItems = block.map((line) => protectTokens(line.text));
    const joined = protectedItems.map((p) => p.masked).join('\n');
    const reply = await withSlot(() => requestGoogle(joined, from ?? 'auto', to));
    const parts = reply.text.split('\n');
    if (parts.length === block.length) {
      return parts.map((part, i) => {
        const text = protectedItems[i].restore(part).trim();
        const final = text && !looksLikeError(text) ? text : block[i].text;
        cacheSet(block[i].text, from, to, final);
        return final;
      });
    }
  } catch {
    // Se traduce línea por línea.
  }
  return Promise.all(block.map((line) => translateOne(line.text, from, to)));
}

/**
 * Traduce una lista de textos manteniendo el orden. Deduplica cadenas repetidas,
 * usa caché en memoria y devuelve la misma cantidad de elementos.
 */
export async function translateLines(lines: string[], to: Lang, from = 'auto'): Promise<string[]> {
  const target = normalizeTarget(to);
  const explicitFrom = normalizeSource(from);
  const out = [...lines];

  if (explicitFrom === target) return out;

  const dedup = new Map<string, PendingLine>();

  lines.forEach((line, index) => {
    const text = line.trim();
    if (!text || !LETTER_RE.test(text)) return;
    if (!isTranslatable(text)) return;

    const effectiveFrom = explicitFrom ?? detectLanguage(text);
    if (explicitFrom === null && effectiveFrom === target) return;

    const cached = cacheGet(text, effectiveFrom, target);
    if (cached !== undefined) {
      if (cached !== text) out[index] = cached;
      return;
    }

    const key = cacheKey(text, effectiveFrom, target);
    const existing = dedup.get(key);
    if (existing) {
      existing.indices.push(index);
    } else {
      dedup.set(key, { indices: [index], text, from: effectiveFrom });
    }
  });

  const pending = Array.from(dedup.values());
  if (!pending.length) return out;

  const known = pending.filter((line) => line.from !== null);
  const unknown = pending.filter((line) => line.from === null);
  const tasks: Promise<void>[] = [];

  for (const lang of Array.from(new Set(known.map((line) => line.from).filter((l): l is string => !!l)))) {
    const group = known.filter((line) => line.from === lang);
    for (const block of chunkLines(group, MAX_CHUNK)) {
      tasks.push(
        translateBlock(block, lang, target).then((translated) => {
          block.forEach((line, i) => {
            const text = translated[i]?.trim();
            if (text && text !== line.text) {
              for (const idx of line.indices) out[idx] = text;
            }
          });
        })
      );
    }
  }

  for (const block of chunkLines(unknown, MAX_CHUNK)) {
    tasks.push(
      Promise.all(block.map((line) => translateOne(line.text, null, target))).then((translated) => {
        block.forEach((line, i) => {
          const text = translated[i]?.trim();
          if (text && text !== line.text) {
            for (const idx of line.indices) out[idx] = text;
          }
        });
      })
    );
  }

  await Promise.all(tasks);
  return out;
}

export async function translateText(text: string, to: string, from = 'auto'): Promise<string> {
  const target = normalizeTarget(to);
  if (!text.trim()) return '';
  const [translated] = await translateLines([text], target, from);
  return translated;
}
