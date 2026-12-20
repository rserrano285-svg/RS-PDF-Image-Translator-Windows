import { createWorker, type Worker } from 'tesseract.js';

const TESSERACT_LANGS: Record<string, string> = {
  es: 'spa', en: 'eng', fr: 'fra', de: 'deu', it: 'ita', pt: 'por',
  nl: 'nld', pl: 'pol', ru: 'rus', zh: 'chi_sim', ja: 'jpn', ko: 'kor',
  ar: 'ara', tr: 'tur', hi: 'hin', sv: 'swe',
};

/** Idiomas que se prueban cuando el usuario no indica el origen. */
function autoLanguages(): string[] {
  const configured = (process.env.REACT_APP_OCR_AUTO_LANGS ?? 'eng,spa')
    .split(',')
    .map((code) => code.trim())
    .filter(Boolean);
  return configured.length ? configured : ['eng', 'spa'];
}

/** Códigos de Tesseract para un idioma de origen (o varios en modo automático). */
export function ocrLanguages(source = 'auto'): string[] {
  if (source === 'auto') return autoLanguages();
  const code = TESSERACT_LANGS[source];
  return [code ?? 'eng'];
}

export interface OcrLine {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Palabra con posición: permite conservar el color y detectar alineación. */
export interface OcrWord {
  str: string;
  x: number;
  y0: number;
  y1: number;
  w: number;
  h: number;
  confidence?: number;
}

export interface OcrResult {
  text: string;
  lines: OcrLine[];
  words: OcrWord[];
}

/* ------------------------------------------------------------------ */
/* Pool de Workers de Tesseract (reutiliza instancias entre pasadas)   */
/* ------------------------------------------------------------------ */

const workerPool = new Map<string, Promise<Worker>>();
const workerQueues = new Map<string, Promise<unknown>>();

function getPooledWorker(langs: string[]): { key: string; promise: Promise<Worker> } {
  const key = langs.join('+');
  let promise = workerPool.get(key);
  if (!promise) {
    promise = createWorker(langs).catch((err) => {
      workerPool.delete(key);
      throw err;
    });
    workerPool.set(key, promise);
  }
  return { key, promise };
}

/** Ejecuta tareas sobre el mismo Worker de forma serializada para evitar condiciones de carrera. */
function runSerialized<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = workerQueues.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  workerQueues.set(
    key,
    next.catch(() => undefined)
  );
  return next;
}

/** Libera todos los Workers en caché (útil para tests o al cerrar). */
export async function terminateOcrWorkers(): Promise<void> {
  const entries = Array.from(workerPool.values());
  workerPool.clear();
  workerQueues.clear();
  await Promise.all(
    entries.map(async (p) => {
      try {
        const w = await p;
        await w.terminate();
      } catch {
        // Ignorar errores al cerrar workers fallidos.
      }
    })
  );
}

/** Convierte la imagen a Blob; tesseract.js acepta mejor blob/DataURL en navegador. */
function toBlob(image: Blob | HTMLCanvasElement): Promise<Blob> {
  return image instanceof Blob
    ? Promise.resolve(image)
    : new Promise((resolve, reject) => {
        image.toBlob((b) => (b ? resolve(b) : reject(new Error('No se pudo generar la imagen para OCR'))), 'image/png');
      });
}

export async function ocrImage(
  image: Blob | HTMLCanvasElement,
  options?: { psm?: string; source?: string; charWhitelist?: string }
): Promise<OcrResult> {
  const langs = ocrLanguages(options?.source ?? 'auto');
  const { key, promise } = getPooledWorker(langs);
  const blob = await toBlob(image);

  return runSerialized(key, async () => {
    const worker = await promise;
    // Restablece los parámetros en cada llamada porque el worker se reutiliza.
    const params: Record<string, string> = {
      tessedit_pageseg_mode: options?.psm ?? '3',
      tessedit_char_whitelist: options?.charWhitelist ?? '',
    };
    await worker.setParameters(params as never);

    // En v7 hay que pedir explícitamente los bloques para obtener posiciones.
    const { data } = await worker.recognize(blob, {}, { text: true, blocks: true });
    const lines: OcrLine[] = [];
    const words: OcrWord[] = [];
    for (const block of data.blocks ?? []) {
      for (const paragraph of block.paragraphs ?? []) {
        for (const line of paragraph.lines ?? []) {
          const str = (line.text ?? '').replace(/\s+/g, ' ').trim();
          if (str) {
            const bbox = line.bbox ?? { x0: 0, y0: 0, x1: 0, y1: 0 };
            lines.push({
              str,
              x: Math.round(bbox.x0 ?? 0),
              y: Math.round(bbox.y0 ?? 0),
              w: Math.max(1, Math.round((bbox.x1 ?? 0) - (bbox.x0 ?? 0))),
              h: Math.max(1, Math.round((bbox.y1 ?? 0) - (bbox.y0 ?? 0))),
            });
          }
          for (const word of line.words ?? []) {
            const text = (word.text ?? '').replace(/\s+/g, ' ').trim();
            if (!text) continue;
            const b = word.bbox ?? { x0: 0, y0: 0, x1: 0, y1: 0 };
            const x = Math.round(b.x0 ?? 0);
            const y0 = Math.round(b.y0 ?? 0);
            const y1 = Math.round(b.y1 ?? 0);
            words.push({
              str: text,
              x,
              y0,
              y1,
              w: Math.max(1, Math.round((b.x1 ?? 0) - x)),
              h: Math.max(1, y1 - y0),
              confidence: typeof word.confidence === 'number' ? word.confidence : undefined,
            });
          }
        }
      }
    }
    return { text: data.text ?? '', lines, words };
  });
}
