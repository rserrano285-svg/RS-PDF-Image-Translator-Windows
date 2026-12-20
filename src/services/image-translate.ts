import { ocrImage, type OcrLine, type OcrWord } from './ocr';
import { detectLanguage, translateLines, type Lang } from './translate';

/* ------------------------------------------------------------------ */
/* Tipos y utilidades básicas                                          */
/* ------------------------------------------------------------------ */

export interface Color {
  r: number;
  g: number;
  b: number;
}

export interface WordLine {
  items: OcrWord[];
  x: number;
  x1: number;
  y0: number;
  y1: number;
  h: number;
  maxH: number;
  lines?: Array<{ x: number; x1: number }>;
  drawX?: number;
}

interface NormalizedOcrLine extends OcrWord {
  drawX?: number;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface ColorSegment {
  text: string;
  wordCount: number;
  color: Color;
  hasStroke: boolean;
  strokeColor: Color;
}

function loadImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('No se pudo cargar la imagen'));
    };
    img.src = url;
  });
}

function toHex(c: Color): string {
  const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`;
}

function luminance(c: Color): number {
  return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
}

function distance(a: Color, b: Color): number {
  return Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function medianOf(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function trimmedMedianColor(samples: Color[]): Color {
  if (!samples.length) return { r: 255, g: 255, b: 255 };
  const lums = samples.map(luminance);
  const medLum = medianOf(lums);
  // Descartamos extremos que suelen ser píxeles de letras vecinas.
  const filtered = samples.filter((c) => Math.abs(luminance(c) - medLum) <= 0.25);
  const pool = filtered.length >= Math.max(3, samples.length * 0.35) ? filtered : samples;
  return {
    r: medianOf(pool.map((c) => c.r)),
    g: medianOf(pool.map((c) => c.g)),
    b: medianOf(pool.map((c) => c.b)),
  };
}

function readPixels(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(ctx.canvas.width, Math.ceil(x + w));
  const y1 = Math.min(ctx.canvas.height, Math.ceil(y + h));
  if (x1 <= x0 || y1 <= y0) return null;
  try {
    return { data: ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data, w: x1 - x0, h: y1 - y0 };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Clasificación y filtros generales                                   */
/* ------------------------------------------------------------------ */

export function shouldUseLineBlocks(lines: OcrWord[], height: number, minimumLines = 12): boolean {
  if (height <= 0 || lines.length < minimumLines) return false;
  const typicalHeight = medianOf(lines.map((line) => line.h));
  const top = Math.min(...lines.map((line) => line.y0));
  const bottom = Math.max(...lines.map((line) => line.y1));
  return typicalHeight <= height * 0.05 && bottom - top >= height * 0.3;
}

export function isHandleOrBrand(text: string): boolean {
  const t = text.trim();
  if (/\s/.test(t)) return false;
  return (
    /^[@#]\w+$/.test(t) ||
    /\.(com|net|org|io|app|gov|edu)\b/i.test(t) ||
    /^https?:\/\//i.test(t) ||
    /^www\./i.test(t)
  );
}

function isUrlLine(text: string): boolean {
  return /(?:https?:\/\/|www\.)/iu.test(text) || /\b[\p{L}\d.-]+\.(?:com|net|org|io|app|gov|edu)\b/iu.test(text);
}

function isSocialMetadataLine(text: string): boolean {
  return /@\S+/u.test(text) && (/\b\d+\s?[smhdw]\b/iu.test(text) || text.trim().split(/\s+/).length <= 8);
}

function isScreenshotMarker(text: string): boolean {
  return /^ALT(?:\s+\S+){0,3}$/iu.test(text.trim());
}

export function isLikelyOcrNoise(text: string): boolean {
  const words = text.match(/\p{L}+/gu) ?? [];
  if (!words.length) return true;
  const shortWords = words.filter((word) => Array.from(word).length <= 2);
  const singleLetters = words.filter((word) => Array.from(word).length === 1).map((word) => word.toLocaleLowerCase());
  if (words.length >= 4 && words.length <= 12 && shortWords.length >= 3 && new Set(singleLetters).size < singleLetters.length) return true;
  // Fragmentos muy cortos con mayoría de letras sueltas (ej. "U N Y E").
  if (words.length >= 3 && singleLetters.length / words.length >= 0.6) return true;
  return false;
}

export function isLikelyNumericHeadline(text: string): boolean {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const digitCount = (text.match(/\d/gu) ?? []).length;
  const letterCount = (text.match(/\p{L}/gu) ?? []).length;
  return tokens.length >= 4 && digitCount >= 2 && letterCount >= 6;
}

/** Reconstruye titulares de póster que el OCR devuelve partidos (ej. "114 OUT OF 115 CHARGES"). */
export function recoverFragmentedNumericHeadline(words: OcrWord[]): OcrWord | null {
  const charges = words
    .filter((word) => /(?:CHARGES|HARGES|ARGES)$/iu.test(word.str.replace(/[^\p{L}]/gu, '').toLocaleUpperCase()))
    .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))[0];
  if (!charges) return null;

  const bandTop = charges.y0 - charges.h * 1.8;
  const bandBottom = charges.y1 + charges.h * 0.6;
  const normalize = (word: OcrWord) => word.str.replace(/[^\p{L}\d]/gu, '').toLocaleUpperCase();
  const nearby = dedupeOcrWords(
    words
      .filter((word) => word.y1 >= bandTop && word.y0 <= bandBottom)
      .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))
  );
  const out = nearby
    .filter((word) => normalize(word) === 'OUT')
    .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))[0];
  const sameLine = (a: OcrWord, b: OcrWord) => {
    const overlap = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
    return overlap >= 0.5 * Math.min(a.h, b.h);
  };
  const of = nearby
    .filter((word) => normalize(word) === 'OF' && !!out && word.x > out.x && sameLine(word, out))
    .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))[0];
  if (!out || !of) return null;

  const numbers = nearby.filter((word) => /^\d{2,4}$/u.test(normalize(word)));
  const before = numbers
    .filter((word) => word.x < out.x && sameLine(word, out))
    .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))[0];
  const after = numbers
    .filter((word) => word.x > of.x && sameLine(word, of))
    .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))[0];
  if (!before || !after) return null;

  const selected = [before, out, of, after, charges];
  const text = `${normalize(before)} OUT OF ${normalize(after)} CHARGES`;
  if (!isLikelyNumericHeadline(text)) return null;

  const x = Math.min(...selected.map((word) => word.x));
  const x1 = Math.max(...selected.map((word) => word.x + word.w));
  const y0 = Math.min(...selected.map((word) => word.y0));
  const y1 = Math.max(...selected.map((word) => word.y1));
  return {
    str: text,
    x,
    y0,
    y1,
    w: x1 - x,
    h: medianOf(selected.map((word) => word.h)),
    confidence: 100,
  };
}

export function recoverFragmentedGuiltyHeadline(words: OcrWord[]): OcrWord | null {
  const normalize = (word: OcrWord) => word.str.replace(/[^\p{L}]/gu, '').toLocaleUpperCase();
  const sameLine = (a: OcrWord, b: OcrWord) =>
    Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) >= 0.5 * Math.min(a.h, b.h);
  const foundWords = words
    .filter((word) => ['FOUND', 'FUUND'].includes(normalize(word)))
    .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0));
  const guiltyWords = words.filter((word) => normalize(word) === 'GUILTY');
  const ofWords = words.filter((word) => normalize(word) === 'OF');

  for (const found of foundWords) {
    for (const guilty of guiltyWords) {
      if (found.x >= guilty.x || !sameLine(found, guilty)) continue;
      for (const ofWord of ofWords) {
        if (guilty.x >= ofWord.x || !sameLine(guilty, ofWord)) continue;
        const selected = [found, guilty, ofWord];
        const x = Math.min(...selected.map((word) => word.x));
        const x1 = Math.max(...selected.map((word) => word.x + word.w));
        const y0 = Math.min(...selected.map((word) => word.y0));
        const y1 = Math.max(...selected.map((word) => word.y1));
        return {
          str: 'FOUND GUILTY OF',
          x,
          y0,
          y1,
          w: x1 - x,
          h: medianOf(selected.map((word) => word.h)),
          confidence: 100,
        };
      }
    }
  }
  return null;
}

const FUNCTION_WORDS = new Set([
  'the', 'of', 'in', 'on', 'at', 'to', 'for', 'and', 'or', 'a', 'an', 'is', 'are', 'was', 'were',
  'by', 'with', 'from', 'off', 'last', 'your', 'my', 'our', 'this', 'that', 'not', 'but', 'all',
  'can', 'will', 'would', 'should', 'could', 'when', 'where', 'what', 'how', 'why', 'out',
]);

/** Etiqueta corta de nombre propio ("Beverly Hills", "Long Beach", "LAX"): no se traduce. */
function isProperNameLabel(text: string): boolean {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length < 1 || tokens.length > 4) return false;
  const cleaned = tokens.map((t) => t.replace(/[^\p{L}\p{N}'’-]/gu, '')).filter(Boolean);
  if (!cleaned.length || cleaned.some((t) => FUNCTION_WORDS.has(t.toLowerCase()))) return false;
  return cleaned.every((t) => /^\p{Lu}\p{Ll}[\p{L}'’-]*$/u.test(t) || /^\p{Lu}{2,4}$/u.test(t));
}

function looksLikeText(str: string): boolean {
  const tokens = str.split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  const alpha = tokens.filter((t) => (t.match(/\p{L}/gu) ?? []).length >= 2 && /^[\p{L}\p{N}'’.,!?¿¡:;"“”()-]+$/u.test(t));
  const ratio = alpha.length / tokens.length;
  if (detectLanguage(str) !== null && alpha.length >= 2 && ratio >= 0.6) return true;
  const avgLen = alpha.reduce((acc, t) => acc + t.length, 0) / Math.max(1, alpha.length);
  return alpha.length >= 3 && ratio >= 0.75 && avgLen >= 3.5;
}

function isMostlyUpper(text: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length < 4) return false;
  const upper = letters.filter((ch) => ch === ch.toUpperCase() && ch !== ch.toLowerCase()).length;
  return upper / letters.length > 0.8;
}

function overlapsMostly(a: OcrWord, b: OcrWord): boolean {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const inter = ix * iy;
  const smaller = Math.min(a.w * a.h, b.w * b.h);
  return smaller > 0 && inter / smaller > 0.35;
}

/** Fusiona detecciones repetidas de distintas pasadas conservando la de mayor confianza. */
export function dedupeOcrWords(words: OcrWord[]): OcrWord[] {
  const sorted = [...words].sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0));
  const out: OcrWord[] = [];
  for (const word of sorted) {
    if (out.some((existing) => overlapsMostly(existing, word))) continue;
    out.push(word);
  }
  return out;
}

/** El OCR secundario siempre lee la copia original; el principal puede leer la de trabajo. */
export function ocrCanvasFor(
  stage: 'primary' | 'secondary',
  working: HTMLCanvasElement,
  source: HTMLCanvasElement
): HTMLCanvasElement {
  return stage === 'secondary' ? source : working;
}

function coveredFraction(rect: Rect, boxes: Rect[]): number {
  const area = Math.max(1, rect.w * rect.h);
  let covered = 0;
  for (const b of boxes) {
    const ix = Math.max(0, Math.min(rect.x + rect.w, b.x + b.w) - Math.max(rect.x, b.x));
    const iy = Math.max(0, Math.min(rect.y + rect.h, b.y + b.h) - Math.max(rect.y, b.y));
    covered += ix * iy;
  }
  return Math.min(1, covered / area);
}

/* ------------------------------------------------------------------ */
/* Agrupación en líneas y párrafos                                     */
/* ------------------------------------------------------------------ */

function alignOf(p: WordLine): 'left' | 'center' {
  const ls = p.lines ?? [];
  if (ls.length < 3) return 'left';
  const width = Math.max(1, p.x1 - p.x);
  const lefts = ls.map((l) => l.x);
  const centers = ls.map((l) => (l.x + l.x1) / 2).sort((a, b) => a - b);
  const medCenter = centers[Math.floor(centers.length / 2)];
  const leftSpread = Math.max(...lefts) - Math.min(...lefts);
  const nearCenter = ls.filter((l) => Math.abs((l.x + l.x1) / 2 - medCenter) <= width * 0.04).length / ls.length;
  return leftSpread > width * 0.05 && nearCenter >= 0.6 ? 'center' : 'left';
}

function groupWordLines(words: OcrWord[], relaxed = false): WordLine[] {
  const passes = (word: OcrWord): boolean => {
    const letters = (word.str.match(/\p{L}/gu) ?? []).length;
    const hasDigit = /\d/.test(word.str);
    if (relaxed) return word.h >= 10 && (word.confidence ?? 100) >= 45 && (letters >= 2 || hasDigit);
    const minConf = letters === 0 && hasDigit ? 45 : 62;
    return (word.confidence ?? 100) >= minConf && word.h >= 10 && (letters >= 2 || hasDigit);
  };

  const accepted = words.filter(passes);

  if (!relaxed) {
    // Recuperamos palabras algo menos seguras que están pegadas a palabras fiables en su misma línea.
    const vOverlap = (a: OcrWord, b: OcrWord) => Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
    const hGap = (a: OcrWord, b: OcrWord) => Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w);
    const pending = words.filter(
      (w) => !accepted.includes(w) && (w.confidence ?? 100) >= 35 && w.h >= 10 && /[\p{L}\d]/u.test(w.str)
    );
    for (let round = 0; round < 5 && pending.length; round += 1) {
      let changed = false;
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        const w = pending[i];
        if (accepted.some((a) => vOverlap(a, w) >= 0.6 * Math.min(a.h, w.h) && hGap(a, w) <= 2.2 * Math.max(a.h, w.h))) {
          accepted.push(w);
          pending.splice(i, 1);
          changed = true;
        }
      }
      if (!changed) break;
    }
  }

  const items = accepted.sort((a, b) => a.y0 - b.y0 || a.x - b.x);
  const lines: WordLine[] = [];

  for (const item of items) {
    let best: WordLine | null = null;
    let bestOverlap = 0;
    for (const line of lines) {
      const overlap = Math.min(line.y1, item.y1) - Math.max(line.y0, item.y0);
      const frac = overlap / Math.max(1, Math.min(item.h, line.y1 - line.y0));
      const hs = line.items.map((i) => i.h).sort((a, b) => a - b);
      const lineMedH = hs[Math.floor((hs.length - 1) / 2)];
      const sizeRatio = Math.max(item.h, lineMedH) / Math.max(1, Math.min(item.h, lineMedH));
      const digitsOnly = (str: string) => !/\p{L}/u.test(str);
      const maxRatio = digitsOnly(item.str) || line.items.every((i) => digitsOnly(i.str)) ? 1.45 : 2.1;
      if (frac >= 0.48 && sizeRatio <= maxRatio && frac > bestOverlap) {
        best = line;
        bestOverlap = frac;
      }
    }
    if (best) {
      best.items.push(item);
      best.x = Math.min(best.x, item.x);
      best.x1 = Math.max(best.x1, item.x + item.w);
      best.y0 = Math.min(best.y0, item.y0);
      best.y1 = Math.max(best.y1, item.y1);
      best.h = Math.max(best.h, item.h);
    } else {
      lines.push({
        items: [item],
        x: item.x,
        x1: item.x + item.w,
        y0: item.y0,
        y1: item.y1,
        h: item.h,
        maxH: item.h,
      });
    }
  }

  // Separa columnas o etiquetas de mapa cuando hay un hueco horizontal grande.
  const splitLines: WordLine[] = [];
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
    const medH = medianOf(line.items.map((i) => i.h));
    let group: OcrWord[] = [];
    const flush = () => {
      if (!group.length) return;
      splitLines.push({
        items: group,
        x: Math.min(...group.map((i) => i.x)),
        x1: Math.max(...group.map((i) => i.x + i.w)),
        y0: Math.min(...group.map((i) => i.y0)),
        y1: Math.max(...group.map((i) => i.y1)),
        h: Math.max(...group.map((i) => i.h)),
        maxH: Math.max(...group.map((i) => i.h)),
      });
      group = [];
    };
    for (const it of line.items) {
      const last = group[group.length - 1];
      if (last && it.x - (last.x + last.w) > Math.max(20, medH * 1.25)) flush();
      group.push(it);
    }
    flush();
  }

  splitLines.sort((a, b) => a.y0 - b.y0 || a.x - b.x);
  const paragraphs: WordLine[] = [];
  for (const line of splitLines) {
    let target: WordLine | null = null;
    const lineText = line.items.map((i) => i.str).join(' ').trim();
    const isMeta = isSocialMetadataLine(lineText) || isUrlLine(lineText) || isScreenshotMarker(lineText);

    if (!isMeta) {
      for (let i = paragraphs.length - 1; i >= 0 && i >= paragraphs.length - 8; i -= 1) {
        const prev = paragraphs[i];
        const prevText = prev.items.map((it) => it.str).join(' ').trim();
        if (isSocialMetadataLine(prevText) || isUrlLine(prevText) || isScreenshotMarker(prevText)) continue;

        const gap = line.y0 - prev.y1;
        const leftAligned = Math.abs(line.x - prev.x) < Math.max(24, (prev.x1 - prev.x) * 0.14);
        const widest = Math.max(prev.x1 - prev.x, line.x1 - line.x);
        const centered = Math.abs((line.x + line.x1) / 2 - (prev.x + prev.x1) / 2) < Math.max(24, widest * 0.05);
        if (!leftAligned && !centered) continue;
        if (gap < -6 || gap > prev.h * (relaxed || centered ? 1.0 : 0.8)) continue;

        const sizeRatio = Math.max(prev.h, line.h) / Math.max(1, Math.min(prev.h, line.h));
        if (sizeRatio > 1.45) break;

        target = prev;
        break;
      }
    }

    if (target) {
      target.items.push(...line.items);
      (target.lines ??= []).push({ x: line.x, x1: line.x1 });
      target.x = Math.min(target.x, line.x);
      target.x1 = Math.max(target.x1, line.x1);
      target.y1 = Math.max(target.y1, line.y1);
    } else {
      paragraphs.push({ ...line, items: [...line.items], lines: [{ x: line.x, x1: line.x1 }] });
    }
  }
  return paragraphs;
}

/** Une bloques contiguos partidos por el OCR antes de borrar/dibujar. */
export function mergeOverlappingParagraphs(paragraphs: WordLine[]): WordLine[] {
  const out: WordLine[] = [];
  for (const source of [...paragraphs].sort((a, b) => a.y0 - b.y0 || a.x - b.x)) {
    let current = { ...source, items: [...source.items], lines: [...(source.lines ?? [])] };
    let merged = true;
    while (merged) {
      merged = false;
      for (let i = 0; i < out.length; i += 1) {
        const q = out[i];
        const ix = Math.max(0, Math.min(current.x1, q.x1) - Math.max(current.x, q.x));
        const iy = Math.max(0, Math.min(current.y1, q.y1) - Math.max(current.y0, q.y0));
        const smaller = Math.min((current.x1 - current.x) * (current.y1 - current.y0), (q.x1 - q.x) * (q.y1 - q.y0));
        const overlaps = smaller > 0 && (ix * iy) / smaller > 0.18;

        const gap = current.y0 - q.y1;
        const sharedX = Math.min(current.x1, q.x1) - Math.max(current.x, q.x);
        const upperText = q.items.map((it) => it.str).join(' ').replace(/\s+/g, ' ').trim();
        const currentText = current.items.map((it) => it.str).join(' ').replace(/\s+/g, ' ').trim();
        const continues =
          (gap >= -6 || overlaps) &&
          gap <= Math.max(10, q.h * 1.25) &&
          sharedX > 0 &&
          /^\p{Ll}/u.test(currentText) &&
          !/[.!?…:;—–-]["'”’]?$/.test(upperText);
        if (!continues) continue;
        current = {
          ...q,
          items: [...q.items, ...current.items],
          x: Math.min(q.x, current.x),
          x1: Math.max(q.x1, current.x1),
          y0: Math.min(q.y0, current.y0),
          y1: Math.max(q.y1, current.y1),
          h: Math.max(q.h, current.h),
          lines: [...(q.lines ?? []), ...(current.lines ?? [])],
        };
        out.splice(i, 1);
        merged = true;
        break;
      }
    }
    out.push(current);
  }
  return out;
}

export function preserveTextLineBlocks(words: NormalizedOcrLine[]): WordLine[] {
  return words.map((word) => ({
    items: [word],
    x: word.x,
    x1: word.x + word.w,
    y0: word.y0,
    y1: word.y1,
    h: word.h,
    maxH: word.h,
    lines: [{ x: word.x, x1: word.x + word.w }],
    drawX: word.drawX,
  }));
}

export function normalizeOcrLines(lines: OcrLine[], words: OcrWord[]): NormalizedOcrLine[] {
  const grouped = lines.map(() => [] as OcrWord[]);
  for (const word of words) {
    if (word.h < 8 || (word.confidence ?? 100) < 20 || !/[\p{L}\p{N}]/u.test(word.str)) continue;
    const center = (word.y0 + word.y1) / 2;
    let closestIndex = -1;
    let closestDistance = Infinity;
    lines.forEach((line, index) => {
      const overlap = Math.min(line.y + line.h, word.y1) - Math.max(line.y, word.y0);
      const dist = Math.abs(line.y + line.h / 2 - center);
      if (overlap > 0 && dist < closestDistance) {
        closestIndex = index;
        closestDistance = dist;
      }
    });
    if (closestIndex >= 0) grouped[closestIndex].push(word);
  }

  return lines.map((line, index) => {
    const assigned = grouped[index].sort((a, b) => a.x - b.x);
    if (!assigned.length) {
      return { str: line.str, x: line.x, y0: line.y, y1: line.y + line.h, w: line.w, h: line.h, confidence: 100 };
    }
    const medianHeight = medianOf(assigned.map((w) => w.h));
    const cleaned = assigned.filter(
      (w) =>
        !(w.str.length <= 2 && !/\p{N}/u.test(w.str) && (w.confidence ?? 100) < 80 && w.h < medianHeight * 0.85)
    );
    const retained = cleaned.length ? cleaned : assigned;
    const first = retained[0];
    const last = retained[retained.length - 1];
    const firstReliable = retained.find((w) => (w.confidence ?? 100) >= 60);
    const leftNoise = line.x < first.x - Math.max(24, medianHeight * 1.5);
    const drawX = leftNoise
      ? first.x
      : firstReliable && first.x < firstReliable.x - Math.max(24, medianHeight * 1.5) && (first.confidence ?? 100) < 45
        ? firstReliable.x
        : undefined;
    const boxX = drawX ?? first.x;
    return {
      str: retained.map((w) => w.str).join(' ').replace(/\s+([,.;:!?])/g, '$1'),
      x: boxX,
      y0: Math.min(...retained.map((w) => w.y0)),
      y1: Math.max(...retained.map((w) => w.y1)),
      w: Math.max(1, last.x + last.w - boxX),
      h: medianHeight,
      confidence: Math.round(medianOf(retained.map((w) => w.confidence ?? 100))),
      drawX,
    };
  });
}

/* ------------------------------------------------------------------ */
/* Muestreo de color, contorno y borrado inteligente                   */
/* ------------------------------------------------------------------ */

function sampleRingColors(ctx: CanvasRenderingContext2D, bx: number, by: number, bw: number, bh: number): Color[] {
  const cw = ctx.canvas.width;
  const ch = ctx.canvas.height;
  const x = Math.max(0, Math.floor(bx));
  const y = Math.max(0, Math.floor(by));
  const w = Math.min(cw - x, Math.ceil(bw));
  const h = Math.min(ch - y, Math.ceil(bh));
  const samples: Color[] = [];
  const t = 3;

  const pushStrip = (sx: number, sy: number, sw: number, sh: number, stepX: number, stepY: number) => {
    const area = readPixels(ctx, sx, sy, sw, sh);
    if (!area) return;
    for (let py = 0; py < area.h; py += stepY) {
      for (let px = 0; px < area.w; px += stepX) {
        const i = (py * area.w + px) * 4;
        if (area.data[i + 3] > 200) samples.push({ r: area.data[i], g: area.data[i + 1], b: area.data[i + 2] });
      }
    }
  };

  if (y - t >= 0) pushStrip(x, y - t, w, t, Math.max(1, Math.floor(w / 24)), 1);
  if (y + h + t <= ch) pushStrip(x, y + h, w, t, Math.max(1, Math.floor(w / 24)), 1);
  if (x - t >= 0) pushStrip(x - t, y, t, h, 1, Math.max(1, Math.floor(h / 12)));
  if (x + w + t <= cw) pushStrip(x + w, y, t, h, 1, Math.max(1, Math.floor(h / 12)));
  return samples;
}

/**
 * Detecta tinta real (evitando sombras/antialiasing) y si la palabra tiene contorno
 * oscuro/claro (ej. titulares blancos con borde negro en pósters).
 */
function sampleWordInk(
  sourceCtx: CanvasRenderingContext2D,
  word: OcrWord,
  bg: Color
): { color: Color; hasStroke: boolean; strokeColor: Color } {
  const area = readPixels(sourceCtx, word.x, word.y0, word.w, word.h);
  const defaultInk: Color = luminance(bg) < 0.5 ? { r: 255, g: 255, b: 255 } : { r: 15, g: 15, b: 15 };
  const defaultStroke: Color = luminance(defaultInk) > 0.5 ? { r: 10, g: 10, b: 10 } : { r: 255, g: 255, b: 255 };
  if (!area) return { color: defaultInk, hasStroke: false, strokeColor: defaultStroke };

  const buckets = new Map<string, { count: number; r: number; g: number; b: number; dist: number; lum: number }>();
  let total = 0;
  let darkCount = 0;
  let brightCount = 0;

  const stepX = Math.max(1, Math.floor(area.w / 60));
  const stepY = Math.max(1, Math.floor(area.h / 20));
  for (let py = 0; py < area.h; py += stepY) {
    for (let px = 0; px < area.w; px += stepX) {
      const i = (py * area.w + px) * 4;
      if (area.data[i + 3] < 200) continue;
      total += 1;
      const c: Color = { r: area.data[i], g: area.data[i + 1], b: area.data[i + 2] };
      const lum = luminance(c);
      if (lum < 0.16) darkCount += 1;
      if (lum > 0.82) brightCount += 1;

      const dist = distance(c, bg);
      if (dist < 95) continue;
      const key = `${c.r >> 4}-${c.g >> 4}-${c.b >> 4}`;
      const bucket = buckets.get(key) ?? { count: 0, r: 0, g: 0, b: 0, dist, lum };
      bucket.count += 1;
      bucket.r += c.r;
      bucket.g += c.g;
      bucket.b += c.b;
      buckets.set(key, bucket);
    }
  }

  if (!total) return { color: defaultInk, hasStroke: false, strokeColor: defaultStroke };

  // Ponderamos contraste y frecuencia para nunca elegir gris oscuro de sombra sobre fondo negro.
  const ranked = Array.from(buckets.values())
    .filter((b) => b.count / total >= 0.025)
    .sort((a, b) => b.count * Math.pow(b.dist, 0.85) - a.count * Math.pow(a.dist, 0.85));

  const best = ranked[0];
  if (!best) return { color: defaultInk, hasStroke: false, strokeColor: defaultStroke };

  let color: Color = { r: best.r / best.count, g: best.g / best.count, b: best.b / best.count };
  // Si el fondo es oscuro y el mejor color también resultó oscuro, forzamos blanco legible.
  if (luminance(bg) < 0.35 && luminance(color) < 0.45) {
    const brightAlt = ranked.find((b) => b.lum > 0.65);
    color = brightAlt
      ? { r: brightAlt.r / brightAlt.count, g: brightAlt.g / brightAlt.count, b: brightAlt.b / brightAlt.count }
      : { r: 255, g: 255, b: 255 };
  }

  // Titular con contorno: presencia fuerte tanto de relleno claro/saturado como de borde negro.
  const brightFrac = brightCount / total;
  const darkFrac = darkCount / total;
  const hasStroke = word.h >= 22 && darkFrac >= 0.14 && brightFrac >= 0.14;
  return { color, hasStroke, strokeColor: { r: 12, g: 12, b: 12 } };
}

/** Agrupa palabras en tramos de color SOLO cuando el color cambia de forma real (nunca por antialiasing). */
function detectColorSegments(p: WordLine, sourceCtx: CanvasRenderingContext2D, bg: Color): ColorSegment[] {
  const segments: ColorSegment[] = [];
  for (const word of p.items) {
    const { color, hasStroke, strokeColor } = sampleWordInk(sourceCtx, word, bg);
    const last = segments[segments.length - 1];
    if (last && distance(last.color, color) < 115) {
      last.text += ` ${word.str}`;
      last.wordCount += 1;
      if (hasStroke) last.hasStroke = true;
    } else {
      segments.push({ text: word.str, wordCount: 1, color, hasStroke, strokeColor });
    }
  }
  return segments;
}

/**
 * Reparte una frase YA traducida (con contexto completo!) entre los tramos de color
 * originales en proporción al número de palabras de cada tramo.
 * Así nunca se traduce palabra por palabra ("Seguir the dinero") y se conservan los resaltados.
 */
export function distributeTranslationAcrossSegments(
  translatedText: string,
  segments: Array<{ wordCount: number; color: Color; hasStroke?: boolean; strokeColor?: Color }>
): Array<{ text: string; color: Color; hasStroke: boolean; strokeColor: Color }> {
  const words = translatedText.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const defaultStroke: Color = { r: 12, g: 12, b: 12 };
  if (segments.length <= 1 || words.length === 1) {
    const seg = segments[0];
    return [{ text: words.join(' '), color: seg.color, hasStroke: !!seg.hasStroke, strokeColor: seg.strokeColor ?? defaultStroke }];
  }

  const totalOrig = Math.max(1, segments.reduce((acc, s) => acc + s.wordCount, 0));
  const out: Array<{ text: string; color: Color; hasStroke: boolean; strokeColor: Color }> = [];
  let cursor = 0;

  segments.forEach((seg, idx) => {
    const isLast = idx === segments.length - 1;
    const share = isLast ? words.length - cursor : Math.max(1, Math.round((seg.wordCount / totalOrig) * words.length));
    const end = isLast ? words.length : Math.min(words.length - (segments.length - 1 - idx), cursor + share);
    const slice = words.slice(cursor, Math.max(cursor, end));
    cursor = Math.max(cursor, end);
    if (slice.length) {
      out.push({
        text: slice.join(' '),
        color: seg.color,
        hasStroke: !!seg.hasStroke,
        strokeColor: seg.strokeColor ?? defaultStroke,
      });
    }
  });
  return out;
}

function drawRoundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * Borra el texto original leyendo SIEMPRE desde `sourceCtx` (inmutable):
 * - Fondo liso: relleno sólido exacto.
 * - Degradado suave: interpolación limpia entre bordes filtrados.
 * - Foto / mapa complejo: tarjeta translúcida redondeada (estilo Google Translate),
 *   evitando los borrones tipo "código de barras".
 */
function eraseBoxFromSource(
  ctx: CanvasRenderingContext2D,
  sourceCtx: CanvasRenderingContext2D,
  bx: number,
  by: number,
  bw: number,
  bh: number
): Color {
  const cw = ctx.canvas.width;
  const ch = ctx.canvas.height;
  const x = Math.max(0, Math.floor(bx));
  const y = Math.max(0, Math.floor(by));
  const w = Math.min(cw - x, Math.ceil(bw));
  const h = Math.min(ch - y, Math.ceil(bh));
  if (w <= 1 || h <= 1) return { r: 255, g: 255, b: 255 };

  const ring = sampleRingColors(sourceCtx, x, y, w, h);
  if (!ring.length) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x, y, w, h);
    return { r: 255, g: 255, b: 255 };
  }

  const solid = trimmedMedianColor(ring);
  const lums = ring.map(luminance).sort((a, b) => a - b);
  const p10 = lums[Math.floor(lums.length * 0.1)];
  const p90 = lums[Math.floor(lums.length * 0.9)];
  const spread = p90 - p10;

  // 1) Fondo liso (capturas, documentos, banners planos, fondos negros).
  if (spread < 0.14) {
    ctx.fillStyle = toHex(solid);
    ctx.fillRect(x, y, w, h);
    return solid;
  }

  // 2) Degradado suave (baja variación entre esquinas/tiras) — nunca barras sobre texto/fotos.
  if (spread < 0.3) {
    const topStrip = readPixels(sourceCtx, x, Math.max(0, y - 3), w, 3);
    const botStrip = readPixels(sourceCtx, x, Math.min(ch - 3, y + h), w, 3);
    const cColors = (strip: ReturnType<typeof readPixels>) => {
      if (!strip) return solid;
      const list: Color[] = [];
      for (let px = 0; px < strip.w; px += Math.max(1, Math.floor(strip.w / 12))) {
        const i = px * 4;
        if (strip.data[i + 3] > 200) list.push({ r: strip.data[i], g: strip.data[i + 1], b: strip.data[i + 2] });
      }
      return trimmedMedianColor(list);
    };
    const topC = cColors(topStrip);
    const botC = cColors(botStrip);
    const grad = ctx.createLinearGradient(x, y, x, y + h);
    grad.addColorStop(0, toHex(topC));
    grad.addColorStop(1, toHex(botC));
    ctx.fillStyle = grad;
    ctx.fillRect(x, y, w, h);
    return {
      r: lerp(topC.r, botC.r, 0.5),
      g: lerp(topC.g, botC.g, 0.5),
      b: lerp(topC.b, botC.b, 0.5),
    };
  }

  // 3) Foto, póster o mapa complejo: tarjeta limpia y legible estilo Google Translate.
  const isDark = luminance(solid) < 0.52;
  const backdrop: Color = isDark ? { r: 16, g: 20, b: 28 } : { r: 248, g: 250, b: 252 };
  ctx.save();
  drawRoundedRect(ctx, x, y, w, h, Math.min(10, Math.max(4, Math.min(w, h) * 0.14)));
  ctx.fillStyle = `rgba(${backdrop.r}, ${backdrop.g}, ${backdrop.b}, 0.88)`;
  ctx.fill();
  ctx.restore();
  return backdrop;
}

/* ------------------------------------------------------------------ */
/* Renderizado de texto con búsqueda binaria y soporte de contorno     */
/* ------------------------------------------------------------------ */

const FONT_NORMAL = (size: number, bold: boolean) => `${bold ? 'bold ' : ''}${size}px "Segoe UI", Arial, Helvetica, sans-serif`;
const FONT_HEADLINE = (size: number) => FONT_NORMAL(size, true);

type FontMaker = (size: number) => string;

interface Run {
  text: string;
  color: Color;
  hasStroke: boolean;
  strokeColor: Color;
}

function pickInk(ink: Color, bg: Color): Color {
  if (distance(ink, bg) >= 170) return ink;
  return luminance(bg) < 0.5 ? { r: 255, g: 255, b: 255 } : { r: 15, g: 15, b: 15 };
}

function drawFlow(
  ctx: CanvasRenderingContext2D,
  runs: Run[],
  x: number,
  top: number,
  maxWidth: number,
  maxHeight: number,
  baseSize: number,
  bg: Color,
  font: FontMaker,
  dry = false,
  opts: { align?: 'left' | 'center'; lineFactor?: number } = {}
): number {
  const lineFactor = opts.lineFactor ?? 1.12;
  const tokens: Array<{ t: string; color: Color; hasStroke: boolean; strokeColor: Color }> = [];
  for (const run of runs) {
    for (const t of run.text.split(/\s+/).filter(Boolean)) {
      tokens.push({ t, color: run.color, hasStroke: run.hasStroke, strokeColor: run.strokeColor });
    }
  }
  if (!tokens.length) return 0;

  interface Placed {
    t: string;
    color: Color;
    hasStroke: boolean;
    strokeColor: Color;
    w: number;
  }

  const layout = (size: number): { rows: Placed[][]; space: number } => {
    ctx.font = font(size);
    const space = ctx.measureText(' ').width;
    const rows: Placed[][] = [];
    let current: Placed[] = [];
    let currentW = 0;
    for (const tok of tokens) {
      const w = ctx.measureText(tok.t).width;
      const add = current.length ? space + w : w;
      if (current.length && currentW + add > maxWidth) {
        rows.push(current);
        current = [{ ...tok, w }];
        currentW = w;
      } else {
        current.push({ ...tok, w });
        currentW += add;
      }
    }
    if (current.length) rows.push(current);
    return { rows, space };
  };

  const rowWidth = (row: Placed[], space: number) =>
    row.reduce((acc, p) => acc + p.w, 0) + space * Math.max(0, row.length - 1);
  const fits = (size: number, l: { rows: Placed[][]; space: number }) =>
    l.rows.every((row) => rowWidth(row, l.space) <= maxWidth + 0.5) && l.rows.length * size * lineFactor <= maxHeight;

  let lo = 7;
  let hi = Math.max(7, Math.min(baseSize, 220));
  let bestSize = 7;
  let best = layout(7);
  const atHi = layout(hi);
  if (fits(hi, atHi)) {
    bestSize = hi;
    best = atHi;
  } else {
    for (let i = 0; i < 16; i += 1) {
      const mid = (lo + hi) / 2;
      const l = layout(mid);
      if (fits(mid, l)) {
        bestSize = mid;
        best = l;
        lo = mid;
      } else {
        hi = mid;
      }
    }
  }

  if (dry) return bestSize;
  ctx.font = font(bestSize);
  ctx.textBaseline = 'alphabetic';
  const lineHeight = bestSize * lineFactor;
  best.rows.forEach((row, index) => {
    const y = Math.min(ctx.canvas.height - 2, top + bestSize * 0.92 + index * lineHeight);
    let cx = opts.align === 'center' ? x + Math.max(0, (maxWidth - rowWidth(row, best.space)) / 2) : x;
    for (const p of row) {
      const fill = pickInk(p.color, bg);
      if (p.hasStroke && bestSize >= 18) {
        ctx.lineJoin = 'round';
        ctx.lineWidth = Math.max(1, bestSize * 0.04);
        ctx.strokeStyle = toHex(p.strokeColor);
        ctx.strokeText(p.t, cx, y);
      }
      ctx.fillStyle = toHex(fill);
      ctx.fillText(p.t, cx, y);
      cx += p.w + best.space;
    }
  });
  return bestSize;
}

/* ------------------------------------------------------------------ */
/* Preprocesamiento OCR y pasadas adaptativas (rápidas)                */
/* ------------------------------------------------------------------ */

function invertedCopy(source: HTMLCanvasElement): HTMLCanvasElement {
  const copy = document.createElement('canvas');
  copy.width = source.width;
  copy.height = source.height;
  const c = copy.getContext('2d');
  if (!c) return source;
  c.drawImage(source, 0, 0);
  const img = c.getImageData(0, 0, copy.width, copy.height);
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i] = 255 - img.data[i];
    img.data[i + 1] = 255 - img.data[i + 1];
    img.data[i + 2] = 255 - img.data[i + 2];
  }
  c.putImageData(img, 0, 0);
  return copy;
}

function brightTextMask(source: HTMLCanvasElement): HTMLCanvasElement {
  const copy = document.createElement('canvas');
  copy.width = source.width;
  copy.height = source.height;
  const c = copy.getContext('2d');
  if (!c) return source;
  c.drawImage(source, 0, 0);
  const img = c.getImageData(0, 0, copy.width, copy.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i];
    const g = d[i + 1];
    const b = d[i + 2];
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const yellow = r > 190 && g > 140 && b < 110;
    const v = lum > 175 || yellow ? 0 : 255;
    d[i] = v;
    d[i + 1] = v;
    d[i + 2] = v;
    d[i + 3] = 255;
  }
  c.putImageData(img, 0, 0);
  return copy;
}

interface ScaledOcr {
  text: string;
  lines: OcrLine[];
  words: OcrWord[];
}

async function ocrAtScale(
  canvas: HTMLCanvasElement,
  mode: 'normal' | 'invert' | 'bright',
  source: string,
  psm = '3'
): Promise<ScaledOcr> {
  const scale = canvas.width >= 1600 ? 1 : Math.min(2.5, 1600 / Math.max(1, canvas.width));
  const work = document.createElement('canvas');
  work.width = Math.max(1, Math.round(canvas.width * scale));
  work.height = Math.max(1, Math.round(canvas.height * scale));
  const wctx = work.getContext('2d');
  if (!wctx) throw new Error('Canvas no disponible');
  wctx.imageSmoothingQuality = 'high';
  wctx.drawImage(canvas, 0, 0, work.width, work.height);

  const input = mode === 'invert' ? invertedCopy(work) : mode === 'bright' ? brightTextMask(work) : work;
  const result = await ocrImage(input, { source, psm });
  const k = 1 / scale;
  work.width = 0;
  work.height = 0;
  return {
    text: result.text,
    lines: result.lines.map((l) => ({ str: l.str, x: l.x * k, y: l.y * k, w: l.w * k, h: l.h * k })),
    words: result.words.map((wd) => ({
      str: wd.str,
      x: wd.x * k,
      y0: wd.y0 * k,
      y1: wd.y1 * k,
      w: wd.w * k,
      h: wd.h * k,
      confidence: wd.confidence,
    })),
  };
}

function averageLuminance(ctx: CanvasRenderingContext2D): number {
  const area = readPixels(ctx, 0, 0, ctx.canvas.width, ctx.canvas.height);
  if (!area) return 1;
  let sum = 0;
  let count = 0;
  const step = Math.max(4, Math.floor((area.w * area.h) / 4000)) * 4;
  for (let i = 0; i < area.data.length; i += step) {
    sum += (0.2126 * area.data[i] + 0.7152 * area.data[i + 1] + 0.0722 * area.data[i + 2]) / 255;
    count += 1;
  }
  return count ? sum / count : 1;
}

/* ------------------------------------------------------------------ */
/* Flujo principal                                                     */
/* ------------------------------------------------------------------ */

export async function translateImageToCanvas(
  blob: Blob,
  to: Lang = 'es',
  from = 'auto'
): Promise<{ canvas: HTMLCanvasElement; text: string; ocrText: string }> {
  const img = await loadImage(blob);
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth || img.width || 800;
  canvas.height = img.naturalHeight || img.height || 600;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas no disponible');
  ctx.drawImage(img, 0, 0);

  // Copia inmutable: muestreo de colores, bordes y pasadas extra leen SIEMPRE de aquí.
  const sourceCanvas = document.createElement('canvas');
  sourceCanvas.width = canvas.width;
  sourceCanvas.height = canvas.height;
  const sourceCtx = sourceCanvas.getContext('2d');
  if (!sourceCtx) throw new Error('Canvas no disponible');
  sourceCtx.drawImage(img, 0, 0);

  const avgLum = averageLuminance(sourceCtx);

  // Pasada 1 (rápida, worker reutilizado).
  const normal = await ocrAtScale(sourceCanvas, 'normal', from);
  const reliableNormal = normal.words.filter((w) => (w.confidence ?? 0) >= 65 && (w.str.match(/\p{L}/gu) ?? []).length >= 2);
  let allWords: OcrWord[] = [...normal.words];

  // Pasada 2 (solo cuando hay zonas oscuras o poco texto confiable — ahorra mucho tiempo en capturas claras).
  if (avgLum < 0.65 || reliableNormal.length < 10) {
    const inverted = await ocrAtScale(sourceCanvas, 'invert', from);
    allWords.push(...inverted.words);
  }

  // Pasada 3 (solo si es imagen oscura/póster y seguimos con poco texto fiable).
  const reliableAfterTwo = dedupeOcrWords(allWords).filter(
    (w) => (w.confidence ?? 0) >= 65 && (w.str.match(/\p{L}/gu) ?? []).length >= 2
  );
  if (reliableAfterTwo.length < 12) {
    const bright = await ocrAtScale(sourceCanvas, 'bright', from);
    allWords.push(...bright.words);
  }

  // Pósters con tipografía estilizada: si el OCR general no leyó nada, probamos
  // bloque único y texto disperso sobre la máscara de texto claro.
  if (!dedupeOcrWords(allWords).length) {
    for (const mode of ['bright', 'normal', 'invert'] as const) {
      for (const psm of ['6', '11']) {
        const pass = await ocrAtScale(sourceCanvas, mode, from, psm);
        allWords.push(...pass.words);
      }
    }
  }

  let words = dedupeOcrWords(allWords);
  // Los titulares de póster suelen salir partidos del OCR; los reconstruimos antes de agrupar.
  const recovered = [
    recoverFragmentedNumericHeadline(words),
    recoverFragmentedGuiltyHeadline(words),
  ].filter((w): w is OcrWord => w !== null);
  if (recovered.length) {
    words = [...words.filter((w) => !recovered.some((r) => overlapsMostly(r, w))), ...recovered];
  }
  const ocrText = normal.lines.length ? normal.lines.map((l) => l.str).join('\n') : normal.text;
  const translatedTexts: string[] = [];
  const doneBoxes: Rect[] = [];

  const normalLineWords = normalizeOcrLines(normal.lines, normal.words);
  const socialScreenshot = normalLineWords.some((word) => isSocialMetadataLine(word.str));
  const useLineBlocks =
    shouldUseLineBlocks(normalLineWords, canvas.height, socialScreenshot ? 6 : 12) && avgLum >= 0.72;

  const paragraphs: WordLine[] = useLineBlocks
    ? preserveTextLineBlocks(normalLineWords)
    : mergeOverlappingParagraphs(groupWordLines(words, false));

  // Espacio libre debajo de cada párrafo.
  for (const p of paragraphs) {
    const below = paragraphs
      .filter((o) => o !== p && o.y0 >= p.y1 - 2 && Math.min(o.x1, p.x1) - Math.max(o.x, p.x) > 0)
      .sort((a, b) => a.y0 - b.y0)[0];
    const free = below ? below.y0 - p.y1 - 4 : canvas.height - p.y1 - 4;
    p.maxH = Math.max(0, Math.min((p.y1 - p.y0) * 0.9, free));
  }

  // Detectar si la imagen es un mapa (muchas etiquetas cortas de nombres propios).
  const textOf = (p: WordLine) => p.items.map((w) => w.str).join(' ').replace(/\s+/g, ' ').trim();
  const labelParagraphs = new Set(paragraphs.filter((p) => isProperNameLabel(textOf(p))));
  const mapMode = labelParagraphs.size >= 5;

  // 1) Filtrar qué párrafos sí deben traducirse (evitar marcas, URLs, escudos, ruido).
  const candidates: Array<{ p: WordLine; full: string }> = [];
  for (const p of paragraphs) {
    if (mapMode && labelParagraphs.has(p)) continue;
    const full = textOf(p);
    if ((full.match(/\p{L}/gu) ?? []).length < 3) continue;
    if (isLikelyOcrNoise(full)) continue;
    if (isHandleOrBrand(full) || isUrlLine(full) || isSocialMetadataLine(full) || isScreenshotMarker(full)) continue;
    // En un mapa, solo traducimos frases reales (ej. titulares o leyendas), no nombres de ciudades.
    if (mapMode && !(looksLikeText(full) || detectLanguage(full) !== null)) continue;
    // Protección básica contra texto curvo suelto dentro de logos/emblemas.
    const avgConf = medianOf(p.items.map((w) => w.confidence ?? 100));
    if (p.items.length <= 2 && avgConf < 68 && !looksLikeText(full)) continue;
    candidates.push({ p, full });
  }

  if (!candidates.length) {
    sourceCanvas.width = 0;
    sourceCanvas.height = 0;
    throw new Error('No se pudo traducir la imagen: no se encontró texto legible o la traducción no cambió el texto.');
  }

  // 2) Traducir TODOS los párrafos completos en un solo lote paralelo (con caché y contexto!).
  const translations = await translateLines(
    candidates.map((c) => c.full),
    to,
    from
  );

  interface Job {
    boxX: number;
    boxY: number;
    boxW: number;
    boxH: number;
    textTop: number;
    textMaxH: number;
    textMaxH1: number;
    singleLine: boolean;
    base: number;
    font: FontMaker;
    textX: number;
    textW: number;
    align: 'left' | 'center';
    lineFactor: number;
    runs: Run[];
    origBg: Color;
  }

  const jobs: Job[] = [];

  candidates.forEach(({ p, full }, idx) => {
    const rawOut = (translations[idx] ?? '').normalize('NFC').replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\u00a0/g, ' ').trim();
    if (!rawOut || rawOut.toLowerCase() === full.toLowerCase()) return;

    const paraH = Math.max(10, p.y1 - p.y0);
    const pad = Math.max(3, Math.round(p.h * 0.12));
    const boxX = Math.max(0, p.x - pad);
    const boxY = Math.max(0, p.y0 - pad);
    const boxH = Math.min(paraH + pad * 2, canvas.height - boxY);
    const boxW = Math.min(p.x1 - p.x + pad * 2 * 1.2, canvas.width - boxX);
    if (coveredFraction({ x: boxX, y: boxY, w: boxW, h: boxH }, doneBoxes) > 0.4) return;
    doneBoxes.push({ x: boxX, y: boxY, w: boxW, h: boxH });

    const ring = sampleRingColors(sourceCtx, boxX, boxY, boxW, boxH);
    const origBg = ring.length ? trimmedMedianColor(ring) : { r: 255, g: 255, b: 255 };
    const colorSegs = detectColorSegments(p, sourceCtx, origBg);

    const upper = isMostlyUpper(full);
    const finalOut = upper ? rawOut.toUpperCase() : rawOut;
    const runs = distributeTranslationAcrossSegments(finalOut, colorSegs);
    if (!runs.length) return;

    translatedTexts.push(rawOut);

    const cxPara = (p.x + p.x1) / 2;
    const centeredByFrame = !socialScreenshot && Math.abs(cxPara - canvas.width / 2) <= canvas.width * 0.06 && p.items.length >= 2;
    const align: 'left' | 'center' = useLineBlocks && socialScreenshot ? 'left' : centeredByFrame ? 'center' : alignOf(p);
    const textX = p.drawX ?? p.x;
    const paraW = Math.max(24, p.x1 - p.x);
    const marginRight = Math.min(textX, 20);
    let availW = useLineBlocks
      ? Math.min(paraW * 1.15, canvas.width - textX - 4)
      : Math.max(paraW, canvas.width - textX - marginRight);
    const centeredW = Math.max(paraW, Math.min(paraW * 1.2, 2 * (Math.min(cxPara, canvas.width - cxPara) - 12)));

    const rightNeighbor = paragraphs
      .filter(
        (o) =>
          o !== p &&
          o.x >= p.x1 - 4 &&
          Math.min(o.y1, p.y1) - Math.max(o.y0, p.y0) > 0.4 * Math.min(o.y1 - o.y0, paraH)
      )
      .sort((a, b) => a.x - b.x)[0];
    if (align === 'left' && rightNeighbor) {
      availW = Math.max(paraW, Math.min(availW, rightNeighbor.x - textX - 8));
    }

    const headline = upper && p.h >= 28;
    const bold = upper && p.h >= 16;
    jobs.push({
      boxX,
      boxY,
      boxW,
      boxH,
      textTop: p.y0,
      textMaxH: Math.min(paraH + p.maxH, canvas.height - p.y0 - 2),
      textMaxH1: Math.min(paraH * 1.12, canvas.height - p.y0 - 2),
      singleLine: paraH <= p.h * 1.6,
      base: Math.max(10, p.h * (useLineBlocks ? 1.0 : 1.12)),
      font: headline ? FONT_HEADLINE : (s) => FONT_NORMAL(s, bold),
      textX: align === 'center' ? Math.max(4, cxPara - centeredW / 2) : textX,
      textW: align === 'center' ? centeredW : availW,
      align,
      lineFactor: align === 'center' ? Math.min(1.28, Math.max(1.1, (paraH / Math.max(1, p.lines?.length ?? 1)) / Math.max(1, p.h * 1.05))) : 1.12,
      runs,
      origBg,
    });
  });

  if (!jobs.length) {
    sourceCanvas.width = 0;
    sourceCanvas.height = 0;
    throw new Error('No se pudo traducir la imagen: no se encontró texto legible o la traducción no cambió el texto.');
  }

  // Limitar altura de cada traducción para que no pise la caja siguiente.
  const occupied: Rect[] = jobs.map((j) => ({ x: j.boxX, y: j.boxY, w: j.boxW, h: j.boxH }));
  for (const job of jobs) {
    const x0 = job.textX;
    const x1 = x0 + job.textW;
    let limit = canvas.height - job.textTop - 2;
    for (const b of occupied) {
      if (b.y < job.textTop + 4 || Math.min(x1, b.x + b.w) - Math.max(x0, b.x) <= 0) continue;
      limit = Math.min(limit, b.y - job.textTop - 3);
    }
    job.textMaxH = Math.max(job.boxH, Math.min(job.textMaxH, limit));
  }

  // 3) Borrar primero todos los originales leyendo de sourceCtx (inmutable).
  const backgrounds = jobs.map((job) => eraseBoxFromSource(ctx, sourceCtx, job.boxX, job.boxY, job.boxW, job.boxH));

  // 4) Dibujar todas las traducciones encima.
  jobs.forEach((job, index) => {
    let maxH = job.textMaxH;
    if (job.singleLine) {
      const oneLine = drawFlow(
        ctx,
        job.runs,
        job.textX,
        job.textTop,
        job.textW,
        job.textMaxH1,
        job.base,
        backgrounds[index],
        job.font,
        true,
        { align: job.align, lineFactor: job.lineFactor }
      );
      if (oneLine >= job.base * 0.72) maxH = job.textMaxH1;
    }
    drawFlow(
      ctx,
      job.runs,
      job.textX,
      job.textTop,
      job.textW,
      maxH,
      job.base,
      backgrounds[index],
      job.font,
      false,
      { align: job.align, lineFactor: job.lineFactor }
    );
  });

  sourceCanvas.width = 0;
  sourceCanvas.height = 0;

  return { canvas, text: translatedTexts.join('\n'), ocrText };
}

export function normalizeImageOutputType(type: string): 'image/png' | 'image/jpeg' | 'image/webp' {
  if (type === 'image/jpeg' || type === 'image/jpg') return 'image/jpeg';
  if (type === 'image/webp') return 'image/webp';
  return 'image/png';
}

export function canvasToBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const normalized = normalizeImageOutputType(type);
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('No se pudo generar la imagen'))),
      normalized
    );
  });
}
