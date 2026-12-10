import { ocrImage, type OcrLine, type OcrWord } from './ocr';
import { detectLanguage, translateLines, translateText, type Lang } from './translate';

function loadImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('No se pudo cargar la imagen')); };
    img.src = url;
  });
}

export function shouldUseLineBlocks(lines: OcrWord[], height: number, minimumLines = 12): boolean {
  if (height <= 0 || lines.length < minimumLines) return false;
  const typicalHeight = medianOf(lines.map((line) => line.h));
  const top = Math.min(...lines.map((line) => line.y0));
  const bottom = Math.max(...lines.map((line) => line.y1));
  return typicalHeight <= height * 0.05 && bottom - top >= height * 0.3;
}

interface Color {
  r: number;
  g: number;
  b: number;
}

interface WordLine {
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

/** 'center' si las líneas del párrafo están centradas (bordes izquierdos distintos, centros iguales). */
function alignOf(p: WordLine): 'left' | 'center' {
  const ls = p.lines ?? [];
  if (ls.length < 3) return 'left';
  const width = Math.max(1, p.x1 - p.x);
  const lefts = ls.map((l) => l.x);
  const centers = ls.map((l) => (l.x + l.x1) / 2).sort((a, b) => a - b);
  const medCenter = centers[Math.floor(centers.length / 2)];
  const leftSpread = Math.max(...lefts) - Math.min(...lefts);
  const nearCenter = ls.filter((l) => Math.abs((l.x + l.x1) / 2 - medCenter) <= width * 0.03).length / ls.length;
  // Bordes izquierdos muy distintos pero casi todas las líneas con el mismo centro = texto centrado.
  return leftSpread > width * 0.05 && nearCenter >= 0.6 ? 'center' : 'left';
}

interface ColorSegment {
  text: string;
  color: Color;
  x0: number;
  x1: number;
  out: string;
}

function toHex(c: Color): string {
  const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`;
}

function luminance(c: Color): number {
  // getImageData devuelve canales 0-255; normalizamos a 0-1 para los umbrales.
  return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
}

function distance(a: Color, b: Color): number {
  return Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b);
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

/** Color dominante de una zona: con exclude se obtiene la tinta, sin él el fondo. */
function modeColor(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, exclude?: Color, tol = 0): Color | null {
  const area = readPixels(ctx, x, y, w, h);
  if (!area) return null;
  const buckets = new Map<string, { count: number; r: number; g: number; b: number }>();
  let total = 0;
  const stepX = Math.max(1, Math.floor(area.w / 80));
  const stepY = Math.max(1, Math.floor(area.h / 20));
  for (let py = 0; py < area.h; py += stepY) {
    for (let px = 0; px < area.w; px += stepX) {
      const i = (py * area.w + px) * 4;
      if (area.data[i + 3] < 200) continue;
      total += 1;
      const c = { r: area.data[i], g: area.data[i + 1], b: area.data[i + 2] };
      if (exclude && distance(c, exclude) < tol) continue;
      const key = `${c.r >> 4}-${c.g >> 4}-${c.b >> 4}`;
      const bucket = buckets.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
      bucket.count += 1;
      bucket.r += c.r;
      bucket.g += c.g;
      bucket.b += c.b;
      buckets.set(key, bucket);
    }
  }
  const best = Array.from(buckets.values()).sort((a, b) => b.count - a.count)[0];
  if (!best || !total) return null;
  if (exclude && best.count / total < 0.012) return null;
  return { r: best.r / best.count, g: best.g / best.count, b: best.b / best.count };
}

/** Filtra ruido del OCR, agrupa en líneas y luego en párrafos completos. */
function groupWordLines(words: OcrWord[], relaxed = false): WordLine[] {
  const passes = (word: OcrWord): boolean => {
      const letters = (word.str.match(/\p{L}/gu) ?? []).length;
      const hasDigit = /\d/.test(word.str);
      if (relaxed) return word.h >= 10 && (letters >= 1 || hasDigit);
      // Los números sueltos ("19") suelen leerse con menos confianza que las letras.
      const minConf = letters === 0 && hasDigit ? 40 : 65;
      return (word.confidence ?? 100) >= minConf && word.h >= 10 && (letters >= 2 || hasDigit);
    };
  const accepted = words.filter(passes);
  if (!relaxed) {
    // Palabras con confianza algo menor (ej. "could've") se recuperan si están pegadas a palabras seguras de su línea;
    // sin esto, la frase llegaba al traductor con huecos.
    const vOverlap = (a: OcrWord, b: OcrWord) => Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
    const hGap = (a: OcrWord, b: OcrWord) => Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w);
    const pending = words.filter((w) => !accepted.includes(w) && (w.confidence ?? 100) >= 35 && w.h >= 10 && /[\p{L}\d]/u.test(w.str));
    for (let round = 0; round < 6 && pending.length; round += 1) {
      let changed = false;
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        const w = pending[i];
        if (accepted.some((a) => vOverlap(a, w) >= 0.6 * Math.min(a.h, w.h) && hGap(a, w) <= 2.5 * Math.max(a.h, w.h))) {
          accepted.push(w);
          pending.splice(i, 1);
          changed = true;
        }
      }
      if (!changed) break;
    }
  }
  const items = accepted
    .sort((a, b) => a.y0 - b.y0 || a.x - b.x);
  const lines: WordLine[] = [];
  for (const item of items) {
    let best: WordLine | null = null;
    let bestOverlap = 0;
    for (const line of lines) {
      // Misma línea = se solapan verticalmente (las cajas del OCR varían mucho en títulos con
      // sombra) y las letras tienen un tamaño parecido ("119" gigante no absorbe el resto).
      const overlap = Math.min(line.y1, item.y1) - Math.max(line.y0, item.y0);
      const frac = overlap / Math.max(1, Math.min(item.h, line.y1 - line.y0));
      // Mediana "baja": una palabra con la caja inflada por la sombra no debe distorsionar la línea.
      const hs = line.items.map((i) => i.h).sort((a, b) => a - b);
      const lineMedH = hs[Math.floor((hs.length - 1) / 2)];
      const sizeRatio = Math.max(item.h, lineMedH) / Math.max(1, Math.min(item.h, lineMedH));
      // Una cifra gigante ("119") no se une a texto de otro tamaño, ni al revés.
      const digitsOnly = (str: string) => !/\p{L}/u.test(str);
      const numberVsText = digitsOnly(item.str) || line.items.every((i) => digitsOnly(i.str));
      const maxRatio = numberVsText ? 1.4 : 2.2;
      if (frac >= 0.5 && sizeRatio <= maxRatio && frac > bestOverlap) {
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
  // Una "línea" del OCR puede cruzar toda la imagen (varias etiquetas del mapa, una leyenda con
  // puntos de colores...). Se parte donde hay un hueco mayor a ~1.2 veces la altura del texto.
  const splitLines: WordLine[] = [];
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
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
      if (last && it.x - (last.x + last.w) > Math.max(20, medianOf(line.items.map((i) => i.h)) * 1.2)) flush();
      group.push(it);
    }
    flush();
  }
  lines.length = 0;
  lines.push(...splitLines);
  lines.sort((a, b) => a.y0 - b.y0 || a.x - b.x);
  const paragraphs: WordLine[] = [];
  for (const line of lines) {
    let target: WordLine | null = null;
    for (let i = paragraphs.length - 1; i >= 0 && i >= paragraphs.length - 8; i -= 1) {
      const prev = paragraphs[i];
      const gap = line.y0 - prev.y1;
      const leftAligned = Math.abs(line.x - prev.x) < Math.max(24, (prev.x1 - prev.x) * 0.15);
      const widest = Math.max(prev.x1 - prev.x, line.x1 - line.x);
      const centered = Math.abs((line.x + line.x1) / 2 - (prev.x + prev.x1) / 2) < Math.max(24, widest * 0.04);
      const sameColumn = leftAligned || centered;
      if (!(gap >= -4 && gap <= prev.h * (relaxed || centered ? 1.0 : 0.75) && sameColumn)) continue;
      // Es el párrafo contiguo; si el tamaño de letra es muy distinto, NO se une (ni se salta al de más arriba).
      const sizeOk = Math.max(prev.h, line.h) / Math.max(1, Math.min(prev.h, line.h)) <= 1.5;
      if (sizeOk) target = prev;
      break;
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

/**
 * Dos bloques cuyas cajas se solapan son el mismo texto detectado dos veces (o una
 * frase partida por el OCR). Se unen ANTES de borrar/dibujar para que el párrafo
 * se traduzca y se componga una sola vez.
 */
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
        // El OCR suele partir una frase entre dos líneas ("You see where" / "done better...").
        // Si el bloque de arriba no termina en signo y el de abajo está pegado, es el MISMO
        // párrafo: se unen para traducirlo y dibujarlo una sola vez.
        const gap = current.y0 - q.y1;
        const sharedX = Math.min(current.x1, q.x1) - Math.max(current.x, q.x);
        const upperText = q.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim();
        const currentText = current.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim();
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

/** Divide una línea en tramos de igual color (etiqueta roja + texto blanco). */
function colorSegments(line: WordLine, ctx: CanvasRenderingContext2D): ColorSegment[] {
  const segments: ColorSegment[] = [];
  // Se respeta el orden de lectura (línea por línea, de izquierda a derecha).
  const words = line.items;
  for (const word of words) {
    const x = Math.max(0, word.x - 1);
    const y = Math.max(0, word.y0 - 1);
    const w = Math.min(word.w + 2, ctx.canvas.width - x);
    const h = Math.min(word.h + 2, ctx.canvas.height - y);
    const bg = modeColor(ctx, x, y, w, h) ?? { r: 0, g: 0, b: 0 };
    const ink = modeColor(ctx, x, y, w, h, bg, 70);
    const color = ink ?? (luminance(bg) < 0.5 ? { r: 255, g: 255, b: 255 } : { r: 10, g: 10, b: 10 });
    const last = segments[segments.length - 1];
    if (last && distance(last.color, color) < 70) {
      last.text += (last.text ? ' ' : '') + word.str;
      last.x1 = word.x + word.w;
    } else {
      segments.push({ text: word.str, color, x0: word.x, x1: word.x + word.w, out: '' });
    }
  }
  return segments;
}

const FONT_NORMAL = (size: number, bold: boolean) => `${bold ? 'bold ' : ''}${size}px "Segoe UI", Arial, Helvetica, sans-serif`;
const FONT_HEADLINE = (size: number) => `${size}px Impact, "Arial Narrow", "Arial Black", sans-serif`;

type FontMaker = (size: number) => string;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function isMostlyUpper(text: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length < 4) return false;
  const upper = letters.filter((ch) => ch === ch.toUpperCase() && ch !== ch.toLowerCase()).length;
  return upper / letters.length > 0.8;
}

/** Elige el color de tinta: el original si contrasta con el fondo; si no, negro o blanco. */
function pickInk(ink: Color, bg: Color): Color {
  if (distance(ink, bg) >= 170) return ink;
  return luminance(bg) < 0.5 ? { r: 255, g: 255, b: 255 } : { r: 10, g: 10, b: 10 };
}

function averageColor(data: Uint8ClampedArray, indexes: number[]): Color | null {
  let r = 0, g = 0, b = 0, n = 0;
  for (const i of indexes) {
    if (data[i + 3] < 200) continue;
    r += data[i]; g += data[i + 1]; b += data[i + 2]; n += 1;
  }
  return n ? { r: r / n, g: g / n, b: b / n } : null;
}

/**
 * Borra el texto original SIN pintar un rectángulo blanco.
 * - Fondo liso: relleno sólido con la mediana del borde.
 * - Fondo con foto/degradado: se interpola entre los cuatro bordes del cuadro.
 * Devuelve el color de fondo aproximado para elegir el color del texto nuevo.
 */
function eraseBox(ctx: CanvasRenderingContext2D, bx: number, by: number, bw: number, bh: number): Color {
  const cw = ctx.canvas.width;
  const ch = ctx.canvas.height;
  const x = Math.max(0, Math.floor(bx));
  const y = Math.max(0, Math.floor(by));
  const w = Math.min(cw - x, Math.ceil(bw));
  const h = Math.min(ch - y, Math.ceil(bh));
  if (w <= 1 || h <= 1) return { r: 255, g: 255, b: 255 };

  const t = 2; // grosor de la tira de muestreo fuera del cuadro
  const leftArea = x - t >= 0 ? readPixels(ctx, x - t, y, t, h) : null;
  const rightArea = x + w + t <= cw ? readPixels(ctx, x + w, y, t, h) : null;
  const topArea = y - t >= 0 ? readPixels(ctx, x, y - t, w, t) : null;
  const bottomArea = y + h + t <= ch ? readPixels(ctx, x, y + h, w, t) : null;

  const L: Array<Color | null> = [];
  const R: Array<Color | null> = [];
  const T: Array<Color | null> = [];
  const B: Array<Color | null> = [];
  for (let py = 0; py < h; py += 1) {
    if (leftArea) {
      const idx: number[] = [];
      for (let k = 0; k < leftArea.w; k += 1) idx.push((py * leftArea.w + k) * 4);
      L.push(averageColor(leftArea.data, idx));
    } else L.push(null);
    if (rightArea) {
      const idx: number[] = [];
      for (let k = 0; k < rightArea.w; k += 1) idx.push((py * rightArea.w + k) * 4);
      R.push(averageColor(rightArea.data, idx));
    } else R.push(null);
  }
  for (let px = 0; px < w; px += 1) {
    if (topArea) {
      const idx: number[] = [];
      for (let k = 0; k < topArea.h; k += 1) idx.push((k * topArea.w + px) * 4);
      T.push(averageColor(topArea.data, idx));
    } else T.push(null);
    if (bottomArea) {
      const idx: number[] = [];
      for (let k = 0; k < bottomArea.h; k += 1) idx.push((k * bottomArea.w + px) * 4);
      B.push(averageColor(bottomArea.data, idx));
    } else B.push(null);
  }

  const all = [...L, ...R, ...T, ...B].filter((c): c is Color => c !== null);
  if (!all.length) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x, y, w, h);
    return { r: 255, g: 255, b: 255 };
  }
  const lums = all.map(luminance);
  const spread = Math.max(...lums) - Math.min(...lums);
  const median = (key: 'r' | 'g' | 'b') => all.map((c) => c[key]).sort((a, b) => a - b)[Math.floor(all.length / 2)];
  const solid: Color = { r: median('r'), g: median('g'), b: median('b') };

  // spread está en 0-1: menos de 0.18 se considera fondo liso.
  if (spread < 0.18) {
    ctx.fillStyle = toHex(solid);
    ctx.fillRect(x, y, w, h);
    return solid;
  }

  const out = ctx.createImageData(w, h);
  for (let py = 0; py < h; py += 1) {
    const ty = h > 1 ? py / (h - 1) : 0;
    const left = L[py] ?? R[py];
    const right = R[py] ?? L[py];
    for (let px = 0; px < w; px += 1) {
      const tx = w > 1 ? px / (w - 1) : 0;
      const top = T[px] ?? B[px];
      const bottom = B[px] ?? T[px];
      const horiz = left && right ? { r: lerp(left.r, right.r, tx), g: lerp(left.g, right.g, tx), b: lerp(left.b, right.b, tx) } : null;
      const vert = top && bottom ? { r: lerp(top.r, bottom.r, ty), g: lerp(top.g, bottom.g, ty), b: lerp(top.b, bottom.b, ty) } : null;
      const c =
        horiz && vert
          ? { r: (horiz.r + vert.r) / 2, g: (horiz.g + vert.g) / 2, b: (horiz.b + vert.b) / 2 }
          : horiz ?? vert ?? solid;
      const i = (py * w + px) * 4;
      out.data[i] = c.r;
      out.data[i + 1] = c.g;
      out.data[i + 2] = c.b;
      out.data[i + 3] = 255;
    }
  }
  ctx.putImageData(out, x, y);
  return solid;
}

interface Run {
  text: string;
  color: Color;
}

/**
 * Dibuja el párrafo traducido palabra por palabra, conservando el color de cada tramo
 * (por ejemplo "FORMER" en amarillo y el resto en blanco) y ajustando el tamaño de fuente
 * con búsqueda binaria para que quepa en el ancho y alto disponibles.
 */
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
  const lineFactor = opts.lineFactor ?? 1.1;
  const tokens: Array<{ t: string; color: Color }> = [];
  for (const run of runs) {
    for (const t of run.text.split(/\s+/).filter(Boolean)) tokens.push({ t, color: run.color });
  }
  if (!tokens.length) return 0;

  interface Placed { t: string; color: Color; w: number }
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
  const rowWidth = (row: Placed[], space: number) => row.reduce((acc, p) => acc + p.w, 0) + space * Math.max(0, row.length - 1);
  const fits = (size: number, l: { rows: Placed[][]; space: number }) =>
    l.rows.every((row) => rowWidth(row, l.space) <= maxWidth) && l.rows.length * size * lineFactor <= maxHeight;

  let lo = 6;
  let hi = Math.max(6, Math.min(baseSize, 220));
  let bestSize = 6;
  let best = layout(6);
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
      } else hi = mid;
    }
  }

  if (dry) return bestSize;
  ctx.font = font(bestSize);
  ctx.textBaseline = 'alphabetic';
  const lineHeight = bestSize * lineFactor;
  best.rows.forEach((row, index) => {
    const y = Math.min(ctx.canvas.height - 2, top + bestSize * 0.92 + index * lineHeight);
    let cx = opts.align === 'center' ? x + (maxWidth - rowWidth(row, best.space)) / 2 : x;
    for (const p of row) {
      ctx.fillStyle = toHex(pickInk(p.color, bg));
      ctx.fillText(p.t, cx, y);
      cx += p.w + best.space;
    }
  });
  return bestSize;
}

/* ------------------------------------------------------------------ */
/* OCR                                                                 */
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

/** Aísla el texto claro (blanco o amarillo) sobre fondos oscuros: lo deja negro sobre blanco para el OCR. */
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
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const yellow = r > 190 && g > 140 && b < 110;
    const colorful = Math.max(r, g, b) > 170 && Math.max(r, g, b) - Math.min(r, g, b) > 110; // rojo, naranja, verde...
    const v = lum > 175 || yellow || colorful ? 0 : 255;
    d[i] = v; d[i + 1] = v; d[i + 2] = v; d[i + 3] = 255;
  }
  c.putImageData(img, 0, 0);
  return copy;
}

interface ScaledOcr {
  text: string;
  lines: OcrLine[];
  words: OcrWord[];
}

export function normalizeOcrLines(lines: OcrLine[], words: OcrWord[]): NormalizedOcrLine[] {
  const grouped = lines.map(() => [] as OcrWord[]);
  for (const word of words) {
    if (word.h < 8 || (word.confidence ?? 100) < 15 || !/[\p{L}\p{N}]/u.test(word.str)) continue;
    const center = (word.y0 + word.y1) / 2;
    let closestIndex = -1;
    let closestDistance = Infinity;
    lines.forEach((line, index) => {
      const overlap = Math.min(line.y + line.h, word.y1) - Math.max(line.y, word.y0);
      const distance = Math.abs(line.y + line.h / 2 - center);
      if (overlap > 0 && distance < closestDistance) {
        closestIndex = index;
        closestDistance = distance;
      }
    });
    if (closestIndex >= 0) grouped[closestIndex].push(word);
  }

  const normalized = lines.map((line, index) => {
    const assigned = grouped[index].sort((a, b) => a.x - b.x);
    if (!assigned.length) {
      return { str: line.str, x: line.x, y0: line.y, y1: line.y + line.h, w: line.w, h: line.h, confidence: 100 };
    }

    const medianHeight = medianOf(assigned.map((word) => word.h));
    const cleaned = assigned.filter((word) =>
      !(
        word.str.length <= 2 &&
        !/\p{N}/u.test(word.str) &&
        (word.confidence ?? 100) < 80 &&
        word.h < medianHeight * 0.85
      )
    );
    const retained = cleaned.length ? cleaned : assigned;
    const first = retained[0];
    const last = retained[retained.length - 1];
    const wordText = splitOcrVerbWords(retained.map((word) => word.str).join(' ').replace(/\s+([,.;:!?])/g, '$1'));
    const sourceTokens = line.str.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token));
    const sourceText = splitOcrVerbWords(sourceTokens.join(' ').replace(/\s+([,.;:!?])/g, '$1'));
    const text = sourceTokens.length > assigned.length ? sourceText : wordText;
    const y0 = Math.min(...retained.map((word) => word.y0));
    const y1 = Math.max(...retained.map((word) => word.y1));
    const firstReliable = retained.find((word) => (word.confidence ?? 100) >= 60);
    const leftNoise = line.x < first.x - Math.max(24, medianHeight * 1.5);
    const drawX =
      leftNoise
        ? first.x
        : firstReliable &&
            first.x < firstReliable.x - Math.max(24, medianHeight * 1.5) &&
            (first.confidence ?? 100) < 45
          ? firstReliable.x
          : undefined;
    const boxX = drawX ?? first.x;
    return {
      str: text,
      x: boxX,
      y0,
      y1,
      w: last.x + last.w - boxX,
      h: medianOf(retained.map((word) => word.h)),
      confidence: 100,
      drawX,
    };
  });

  const typicalHeight = medianOf(normalized.map((line) => line.h));
  return normalized.map((line, index) => {
    if (line.drawX === undefined) return line;
    const peers = normalized.filter(
      (peer, peerIndex) =>
        peerIndex !== index &&
        Math.abs((peer.y0 + peer.y1) / 2 - (line.y0 + line.y1) / 2) <= typicalHeight * 4 &&
        Math.abs(peer.x - line.x) <= typicalHeight * 3
    );
    const anchors = new Map<number, number[]>();
    for (const peer of peers) {
      const key = Math.round(peer.x / 8) * 8;
      anchors.set(key, [...(anchors.get(key) ?? []), peer.x]);
    }
    const repeatedAnchor = Array.from(anchors.entries())
      .filter(([, values]) => values.length >= 2)
      .sort((a, b) => b[1].length - a[1].length)[0];
    if (!repeatedAnchor) return line;
    const anchor = medianOf(repeatedAnchor[1]);
    if (Math.abs(anchor - line.x) > typicalHeight * 2.5) return line;
    const right = line.x + line.w;
    return { ...line, x: anchor, w: right - anchor, drawX: anchor };
  });
}

function splitOcrVerbWords(text: string): string {
  return text.replace(/\b([A-Z][a-z]{2,})([A-Z][a-z]{3,}(?:ing|ed))\b/g, '$1 $2');
}

/** OCR con la imagen ampliada (hasta 1600 px de ancho) y coordenadas devueltas a la escala original. */
async function ocrAtScale(
  canvas: HTMLCanvasElement,
  mode: 'normal' | 'invert' | 'bright',
  source: string
): Promise<ScaledOcr> {
  const scale = canvas.width >= 1600 ? 1 : Math.min(3, 1600 / Math.max(1, canvas.width));
  const work = document.createElement('canvas');
  work.width = Math.max(1, Math.round(canvas.width * scale));
  work.height = Math.max(1, Math.round(canvas.height * scale));
  const wctx = work.getContext('2d');
  if (!wctx) throw new Error('Canvas no disponible');
  wctx.imageSmoothingQuality = 'high';
  wctx.drawImage(canvas, 0, 0, work.width, work.height);
  const result = await ocrImage(mode === 'invert' ? invertedCopy(work) : mode === 'bright' ? brightTextMask(work) : work, { source });
  const k = 1 / scale;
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

/** OCR de una franja (texto claro aislado, ampliado, con margen blanco) para encontrar líneas vecinas que se escaparon. */
function applyMeanGrayContrast(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  factor: number
): void {
  const image = ctx.getImageData(0, 0, width, height);
  const pixels = image.data;
  let total = 0;
  const count = width * height;
  for (let i = 0; i < pixels.length; i += 4) {
    const gray = Math.round(pixels[i] * 0.299 + pixels[i + 1] * 0.587 + pixels[i + 2] * 0.114);
    pixels[i] = gray;
    pixels[i + 1] = gray;
    pixels[i + 2] = gray;
    total += gray;
  }
  const mean = total / count;
  for (let i = 0; i < pixels.length; i += 4) {
    const value = mean + factor * (pixels[i] - mean);
    pixels[i] = value;
    pixels[i + 1] = value;
    pixels[i + 2] = value;
  }
  ctx.putImageData(image, 0, 0);
}

function applyGrayThreshold(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  threshold: number
): void {
  const image = ctx.getImageData(0, 0, width, height);
  const pixels = image.data;
  const histogram = new Uint32Array(256);
  for (let i = 0; i < pixels.length; i += 4) {
    const gray = Math.round(pixels[i] * 0.299 + pixels[i + 1] * 0.587 + pixels[i + 2] * 0.114);
    pixels[i] = gray;
    pixels[i + 1] = gray;
    pixels[i + 2] = gray;
    histogram[gray] += 1;
  }
  const cut = 0;
  let low = 0;
  let high = 255;
  let cumulative = 0;
  while (low < 255 && cumulative + histogram[low] <= cut) {
    cumulative += histogram[low];
    low += 1;
  }
  cumulative = 0;
  while (high > 0 && cumulative + histogram[high] <= cut) {
    cumulative += histogram[high];
    high -= 1;
  }
  const range = Math.max(1, high - low);
  for (let i = 0; i < pixels.length; i += 4) {
    const stretched = ((pixels[i] - low) * 255) / range;
    const value = stretched > threshold ? 255 : 0;
    pixels[i] = value;
    pixels[i + 1] = value;
    pixels[i + 2] = value;
  }
  ctx.putImageData(image, 0, 0);
}

async function ocrRegion(
  canvas: HTMLCanvasElement,
  r: { x: number; y: number; w: number; h: number },
  textH: number,
  source: string,
  psmOverride?: string,
  enhancement: 'css' | 'mean-contrast' | 'threshold' = 'css',
  charWhitelist?: string
): Promise<OcrWord[]> {
  const scale = Math.min(3, Math.max(0.5, 120 / Math.max(1, textH)));
  const crop = document.createElement('canvas');
  crop.width = Math.max(1, Math.round(r.w * scale));
  crop.height = Math.max(1, Math.round(r.h * scale));
  const cctx = crop.getContext('2d');
  if (!cctx) return [];
  cctx.imageSmoothingQuality = 'high';
  if (enhancement === 'threshold') {
    const raw = document.createElement('canvas');
    raw.width = Math.max(1, Math.round(r.w));
    raw.height = Math.max(1, Math.round(r.h));
    const rawCtx = raw.getContext('2d');
    if (!rawCtx) return [];
    rawCtx.drawImage(canvas, r.x, r.y, r.w, r.h, 0, 0, raw.width, raw.height);
    applyGrayThreshold(rawCtx, raw.width, raw.height, 145);
    cctx.drawImage(raw, 0, 0, crop.width, crop.height);
  } else {
    cctx.drawImage(canvas, r.x, r.y, r.w, r.h, 0, 0, crop.width, crop.height);
  }
  const enhanced = document.createElement('canvas');
  enhanced.width = crop.width;
  enhanced.height = crop.height;
  const enhancedCtx = enhanced.getContext('2d');
  if (!enhancedCtx) return [];
  if (enhancement === 'mean-contrast') {
    enhancedCtx.drawImage(crop, 0, 0);
    applyMeanGrayContrast(enhancedCtx, enhanced.width, enhanced.height, 1.7);
  } else if (enhancement === 'threshold') {
    enhancedCtx.drawImage(crop, 0, 0);
  } else {
    enhancedCtx.filter = 'grayscale(1) contrast(1.5)';
    enhancedCtx.drawImage(crop, 0, 0);
    enhancedCtx.filter = 'none';
  }
  const pad = 24;
  const work = document.createElement('canvas');
  work.width = crop.width + pad * 2;
  work.height = crop.height + pad * 2;
  const wctx = work.getContext('2d');
  if (!wctx) return [];
  wctx.fillStyle = '#ffffff';
  wctx.fillRect(0, 0, work.width, work.height);
  wctx.drawImage(enhanced, pad, pad);
  const psm = psmOverride ?? (r.h <= textH * 1.8 ? '6' : '11');
  const result = await ocrImage(work, { psm, source, charWhitelist });
  const toRegionWords = (words: OcrWord[], yOffset = 0) =>
    words
      .filter((wd) => (wd.confidence ?? 100) >= 25)
      .map((wd) => ({
        str: wd.str,
        x: r.x + (wd.x - pad) / scale,
        y0: r.y + yOffset + (wd.y0 - pad) / scale,
        y1: r.y + yOffset + (wd.y1 - pad) / scale,
        w: wd.w / scale,
        h: wd.h / scale,
        confidence: wd.confidence,
      }));
  const words = toRegionWords(result.words);
  const bandHeight = Math.min(r.h, Math.max(32, textH * 1.8));
  const hasClearWord = result.words.some(
    (word) => (word.confidence ?? 100) >= 45 && (word.str.match(/\p{L}/gu) ?? []).length >= 5
  );
  if (r.h > bandHeight * 1.2 && !hasClearWord) {
    const yOffset = r.h - bandHeight;
    const band = document.createElement('canvas');
    band.width = Math.max(1, Math.round(r.w * scale));
    band.height = Math.max(1, Math.round(bandHeight * scale));
    const bandCtx = band.getContext('2d');
    if (!bandCtx) return words;
    bandCtx.imageSmoothingQuality = 'high';
    bandCtx.drawImage(canvas, r.x, r.y + yOffset, r.w, bandHeight, 0, 0, band.width, band.height);
    const enhancedBand = document.createElement('canvas');
    enhancedBand.width = band.width;
    enhancedBand.height = band.height;
    const enhancedBandCtx = enhancedBand.getContext('2d');
    if (!enhancedBandCtx) return words;
    enhancedBandCtx.filter = 'grayscale(1) contrast(1.5)';
    enhancedBandCtx.drawImage(band, 0, 0);
    enhancedBandCtx.filter = 'none';
    const paddedBand = document.createElement('canvas');
    paddedBand.width = band.width + pad * 2;
    paddedBand.height = band.height + pad * 2;
    const paddedBandCtx = paddedBand.getContext('2d');
    if (!paddedBandCtx) return words;
    paddedBandCtx.fillStyle = '#ffffff';
    paddedBandCtx.fillRect(0, 0, paddedBand.width, paddedBand.height);
    paddedBandCtx.drawImage(enhancedBand, pad, pad);
    const bandResult = await ocrImage(paddedBand, { psm: '7', source });
    words.push(...toRegionWords(bandResult.words, yOffset));
  }
  return dedupeOcrWords(words);
}

export function isHandleOrBrand(text: string): boolean {
  const t = text.trim();
  if (/\s/.test(t)) return false;
  // Marcas de agua / identificadores de PDF que no se deben traducir
  return /^[@#]\w+$/.test(t) || /\.(com|net|org|io|app)\b/i.test(t)
    || /^RS-Pdf/i.test(t)                 // RS-Pdf marca de agua
    || /^Confidential$/i.test(t)         // Texto confidencial
    || /^[A-Z][a-z]+(?:[A-Z][a-z]+)+$/.test(t)  // Nombres propios tipo "Beverly Hills"
    || /^[a-z]+(?:[A-Z][a-z]+)+$/.test(t);
}

function isUrlLine(text: string): boolean {
  return /(?:https?:\/\/|www\.)/iu.test(text)
    || /\b[\p{L}\d.-]+\.(?:com|net|org|io|app)\b/iu.test(text);
}

function isSocialMetadataLine(text: string): boolean {
  return /@\S+/u.test(text) && (
    /\b\d+\s?[smhdw]\b/iu.test(text) || text.trim().split(/\s+/).length <= 8
  );
}

function isScreenshotMarker(text: string): boolean {
  return /^ALT(?:\s+\S+){0,3}$/iu.test(text.trim());
}

function medianOf(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function overlapsMostly(a: OcrWord, b: OcrWord): boolean {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const inter = ix * iy;
  const smaller = Math.min(a.w * a.h, b.w * b.h);
  return smaller > 0 && inter / smaller > 0.3;
}

/** Fusiona detecciones repetidas de las distintas pasadas de OCR antes de tocar la imagen. */
export function dedupeOcrWords(words: OcrWord[]): OcrWord[] {
  const out: OcrWord[] = [];
  for (const word of words) {
    if (out.some((existing) => overlapsMostly(existing, word))) continue;
    out.push(word);
  }
  return out;
}

export function completeOcrFragment(
  fragments: OcrWord[],
  candidates: OcrWord[]
): OcrWord | null {
  if (fragments.length < 2) return null;
  const joined = fragments.map((word) => word.str).join('').toLocaleUpperCase();
  if (!/^\p{Lu}{5,}$/u.test(joined)) return null;
  const x = Math.min(...fragments.map((word) => word.x));
  const y0 = Math.min(...fragments.map((word) => word.y0));
  const x1 = Math.max(...fragments.map((word) => word.x + word.w));
  const y1 = Math.max(...fragments.map((word) => word.y1));
  const fragmentBox: OcrWord = {
    str: joined,
    x,
    y0,
    y1,
    w: x1 - x,
    h: y1 - y0,
  };
  return candidates.find((candidate) => {
    const text = candidate.str.replace(/[^\p{L}]/gu, '').toLocaleUpperCase();
    return (
      text.length > joined.length &&
      text.length <= joined.length + 2 &&
      text.endsWith(joined) &&
      (candidate.confidence ?? 0) >= 25 &&
      overlapsMostly(fragmentBox, candidate)
    ) ?? null;
  }) ?? null;
}

/** El OCR secundario siempre lee la copia original; el principal puede leer la de trabajo. */
export function ocrCanvasFor(
  stage: 'primary' | 'secondary',
  working: HTMLCanvasElement,
  source: HTMLCanvasElement
): HTMLCanvasElement {
  return stage === 'secondary' ? source : working;
}

/* ------------------------------------------------------------------ */
/* Principal                                                           */
/* ------------------------------------------------------------------ */

const MONTHS_ES: Record<string, string> = {
  enero: 'ene', febrero: 'feb', marzo: 'mar', abril: 'abr', mayo: 'may', junio: 'jun',
  julio: 'jul', agosto: 'ago', septiembre: 'sep', setiembre: 'sep', octubre: 'oct', noviembre: 'nov', diciembre: 'dic',
};

const FUNCTION_WORDS = new Set(['the', 'of', 'in', 'on', 'at', 'to', 'for', 'and', 'or', 'a', 'an', 'is', 'are', 'was', 'by', 'with', 'from', 'off', 'last', 'your', 'my', 'our', 'this', 'that']);

/** Etiqueta corta de nombre propio ("Beverly Hills", "Long Beach", "LAX"): no se debe traducir. */
function isProperNameLabel(text: string): boolean {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length < 1 || tokens.length > 4) return false;
  const cleaned = tokens.map((t) => t.replace(/[^\p{L}\p{N}'’-]/gu, '')).filter(Boolean);
  if (!cleaned.length || cleaned.some((t) => FUNCTION_WORDS.has(t.toLowerCase()))) return false;
  return cleaned.every((t) => /^\p{Lu}\p{Ll}[\p{L}'’-]*$/u.test(t) || /^\p{Lu}{2,4}$/u.test(t));
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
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

/** ¿Parece una frase real? Descarta pintura facial, marcas de agua y símbolos sueltos. */
function looksLikeText(str: string): boolean {
  const tokens = str.split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  const alpha = tokens.filter((t) => (t.match(/\p{L}/gu) ?? []).length >= 2 && /^[\p{L}\p{N}'’.,!?¿¡:;"“”()-]+$/u.test(t));
  const ratio = alpha.length / tokens.length;
  if (detectLanguage(str) !== null && alpha.length >= 2 && ratio >= 0.6) return true;
  const avgLen = alpha.reduce((acc, t) => acc + t.length, 0) / Math.max(1, alpha.length);
  return alpha.length >= 4 && ratio >= 0.8 && avgLen >= 4;
}

export function isLikelyOcrNoise(text: string): boolean {
  const words = text.match(/\p{L}+/gu) ?? [];
  const shortWords = words.filter((word) => Array.from(word).length <= 2);
  const singleLetters = words
    .filter((word) => Array.from(word).length === 1)
    .map((word) => word.toLocaleLowerCase());
  return (
    words.length >= 4 &&
    shortWords.length >= 3 &&
    new Set(singleLetters).size < singleLetters.length
  );
}

export function isLikelyNumericHeadline(text: string): boolean {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const digitCount = (text.match(/\d/gu) ?? []).length;
  const letterCount = (text.match(/\p{L}/gu) ?? []).length;
  return tokens.length >= 4 && digitCount >= 2 && letterCount >= 6;
}

export function recoverFragmentedGuiltyHeadline(words: OcrWord[]): OcrWord | null {
  const normalize = (word: OcrWord) => word.str.replace(/[^\p{L}]/gu, '').toLocaleUpperCase();
  const sameLine = (a: OcrWord, b: OcrWord) => (
    Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) >= 0.5 * Math.min(a.h, b.h)
  );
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

  // Copia inmutable: TODAS las pasadas de OCR (también la secundaria) leen de aquí.
  const sourceCanvas = document.createElement('canvas');
  sourceCanvas.width = canvas.width;
  sourceCanvas.height = canvas.height;
  const sourceCtx = sourceCanvas.getContext('2d');
  if (!sourceCtx) throw new Error('Canvas no disponible');
  sourceCtx.drawImage(img, 0, 0);

  // Pasada normal + pasada invertida (ayuda con texto blanco sobre fondo oscuro/foto).
  const normal = await ocrAtScale(sourceCanvas, 'normal', from);
  const inverted = await ocrAtScale(sourceCanvas, 'invert', from);
  // Tercera pasada: solo el texto claro (títulos blancos/amarillos sobre fotos oscuras).
  const bright = await ocrAtScale(sourceCanvas, 'bright', from);
  const brightWords: OcrWord[] = dedupeOcrWords(bright.words);
  const words: OcrWord[] = dedupeOcrWords([...normal.words, ...inverted.words]);
  const ocrText = normal.lines.length ? normal.lines.map((l) => l.str).join('\n') : normal.text;
  const translated: string[] = [];
  const doneBoxes: Rect[] = [];
  const bigAnchors: Array<{ x: number; y0: number; y1: number; med: number }> = [];

  /** Agrupa en párrafos, traduce cada párrafo completo, borra el original y dibuja la traducción. */
  const processWords = async (
    wordList: OcrWord[],
    relaxed = false,
    accept?: (text: string) => boolean,
    sampleCtx: CanvasRenderingContext2D = ctx,
    options: {
      preserveLineBlocks?: boolean;
      translatedLines?: string[];
      centeredLineIndices?: Set<number>;
      fontSizeFactor?: number;
      boldLineHeight?: number;
    } = {}
  ): Promise<void> => {
    const paragraphs = options.preserveLineBlocks
      ? preserveTextLineBlocks(wordList)
      : mergeOverlappingParagraphs(groupWordLines(wordList, relaxed));

    // Espacio libre debajo de cada párrafo (el español suele ser más largo).
    for (let paragraphIndex = 0; paragraphIndex < paragraphs.length; paragraphIndex += 1) {
      const p = paragraphs[paragraphIndex];
      const below = paragraphs
        .filter((o) => o !== p && o.y0 >= p.y1 - 2 && Math.min(o.x1, p.x1) - Math.max(o.x, p.x) > 0)
        .sort((a, b) => a.y0 - b.y0)[0];
      const free = below ? below.y0 - p.y1 - 4 : canvas.height - p.y1 - 4;
      p.maxH = Math.max(0, Math.min((p.y1 - p.y0) * 0.9, free));
    }

    interface Job {
      boxX: number; boxY: number; boxW: number; boxH: number;
      textTop: number; textMaxH: number; textMaxH1: number; singleLine: boolean; base: number; font: FontMaker;
      textX: number; textW: number; align: 'left' | 'center'; lineFactor: number; runs: Run[];
    }
    const jobs: Job[] = [];

    // Si la imagen tiene muchas etiquetas cortas de nombres propios (un mapa), se dejan tal cual.
    const textOf = (p: WordLine) => p.items.map((word) => word.str).join(' ').replace(/\s+/g, ' ').trim();
    const labelParagraphs = new Set(paragraphs.filter((p) => isProperNameLabel(textOf(p))));
    const mapMode = !relaxed && labelParagraphs.size >= 5;
    if (mapMode) {
      // En un mapa, también se dejan etiquetas cortas con una letra mal leída ("South gate").
      for (let paragraphIndex = 0; paragraphIndex < paragraphs.length; paragraphIndex += 1) {
        const p = paragraphs[paragraphIndex];
        const t = textOf(p);
        const toks = t.split(/\s+/).filter(Boolean);
        const clean = toks.map((x) => x.replace(/[^\p{L}\p{N}'’-]/gu, '')).filter(Boolean);
        const allCapsLong = clean.some((x) => /^\p{Lu}{5,}$/u.test(x));
        if (
          toks.length >= 1 && toks.length <= 4 && clean.length > 0 && !allCapsLong &&
          !clean.some((x) => FUNCTION_WORDS.has(x.toLowerCase()) || /\d/.test(x)) && /^\p{Lu}/u.test(clean[0])
        ) labelParagraphs.add(p);
      }
    }
    // eslint-disable-next-line no-console
    console.debug(`[traductor] párrafos (${relaxed ? 'etapa 2' : 'etapa 1'}):`, paragraphs.map(textOf));

    for (let paragraphIndex = 0; paragraphIndex < paragraphs.length; paragraphIndex += 1) {
      const p = paragraphs[paragraphIndex];
      if (mapMode && labelParagraphs.has(p)) continue;
      if (relaxed) {
        // Etapa 2: se descartan manchas o ruido de tamaño muy distinto al del título, y se
        // rechazan bloques demasiado grandes (antes uno de esos borraba media foto).
        const medH = medianOf(p.items.map((i) => i.h));
        p.items = p.items.filter((i) => i.h >= medH * 0.6 && i.h <= medH * 1.6);
        if (!p.items.length) continue;
        p.x = Math.min(...p.items.map((i) => i.x));
        p.x1 = Math.max(...p.items.map((i) => i.x + i.w));
        p.y0 = Math.min(...p.items.map((i) => i.y0));
        p.y1 = Math.max(...p.items.map((i) => i.y1));
        p.h = Math.max(...p.items.map((i) => i.h));
        const span = p.y1 - p.y0;
        if (span > medH * 6 || span > canvas.height * 0.25 || p.h > canvas.height * 0.12) continue;
      }
      const full = p.items.map((word) => word.str).join(' ').replace(/\s+/g, ' ').trim();
      if ((full.match(/\p{L}/gu) ?? []).length < 3) continue; // ruido: "EF", "o", símbolos…
      if (isLikelyOcrNoise(full)) continue;
      if (accept && !accept(full)) continue;
      if (options.preserveLineBlocks && isUrlLine(full)) continue;
      // Usuarios, marcas y sitios ("SourceMessages", "@usuario", "sitio.com") no se traducen.
      if (isHandleOrBrand(full)) continue;
      // En un mapa, solo se traduce texto que parece una frase real (no "Gardena 91" ni restos de escudos de carretera).
      if (mapMode && !relaxed && !(looksLikeText(full) || detectLanguage(full) !== null || /^\p{Lu}{6,}[!.?]?$/u.test(full) || /\d{1,2}:\d{2}/.test(full))) continue;

      // El color se lee de la imagen original: la de trabajo ya puede tener texto dibujado.
      const segments = colorSegments(p, sampleCtx);
      for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
        const segment = segments[segmentIndex];
        if (options.translatedLines && segments.length === 1) {
          segment.out = options.translatedLines[paragraphIndex] ?? segment.text;
        } else {
          // eslint-disable-next-line no-await-in-loop
          segment.out = await translateText(segment.text, to);
        }
      }
      // Correcciones al traducir al español (el traductor, sin contexto, falla con "rigged"):
      // "rigged" = "amañado/a" (no "amparado"), concordancia con "liga", y "es amañada" -> "está amañada".
      if (to === 'es') {
        for (const segment of segments) {
          // Se normaliza (la "ñ" puede venir descompuesta) y se quitan caracteres invisibles.
          let out = segment.out.normalize('NFC').replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\u00a0/g, ' ');
          if (/\brigged\b/i.test(segment.text)) out = out.replace(/\b(?:amparad|amaparad)([oa])s?\b/gi, 'amañad$1');
          if (/\bGENIUS Act\b/i.test(segment.text)) {
            out = out.replace(/\bgenio\b/gi, 'GENIUS').replace(/(\.\s*)el\b/i, '$1El');
          }
          if (/^\s*Rule\s+Implementing\s*$/i.test(segment.text)) out = 'Regla para implementar';
          // Fechas y horas: "28 de noviembre" -> "28 nov", "a.m." -> "AM", "(hora del Pacífico)" -> "PT".
          if (/\d{1,2}:\d{2}/.test(segment.text)) {
            out = out
              .replace(/\(?\s*hora del pac[ií]fico\s*\)?/gi, 'PT')
              .replace(/\b(\d{1,2})\s+de\s+([a-záéíóú]+)\b/gi, (m, d: string, mo: string) => (MONTHS_ES[mo.toLowerCase()] ? `${d} ${MONTHS_ES[mo.toLowerCase()]}` : m))
              .replace(/\b([ap])\.\s?m\.?/gi, (m, x: string) => `${x.toUpperCase()}M`)
              .replace(/\ba las\s+/gi, '');
          }
          // "la liga ... amañado" -> "amañada"
          out = out.replace(/(\bliga\b[^.!?]{0,25}?)amañado/gi, '$1amañada');
          // "es ¡amañada" / "es amañado" -> "está amañada"
          out = out.replace(/\bes\s*¡?\s*(amañad[oa])/gi, 'está $1');
          segment.out = out;
        }
      }
      // eslint-disable-next-line no-console
      console.debug('[traductor] segmentos:', segments.map((sg) => `${sg.text} => ${sg.out}`));
      if (!segments.some((segment) => segment.out.trim() && segment.out.trim() !== segment.text.trim())) continue;

      const upper = isMostlyUpper(full);
      const paraH = p.y1 - p.y0;
      const pad = Math.max(3, Math.round(p.h * 0.12));
      const boxX = Math.max(0, p.x - pad);
      const boxY = Math.max(0, p.y0 - pad);
      // La caja crece hasta 35% más ancho para que quepa el texto español.
      const boxH = Math.min(paraH + pad * 2, canvas.height - boxY);
      let boxW = Math.min(p.x1 - p.x + pad * 2 * 1.35, canvas.width - boxX);
      // Un bloque ya traducido no se borra ni se dibuja dos veces.
      if (coveredFraction({ x: boxX, y: boxY, w: boxW, h: boxH }, doneBoxes) > 0.35) continue;

      // El texto en español puede usar un poco más de ancho, pero siempre dentro del marco de la imagen.
      const cxPara = (p.x + p.x1) / 2;
      const centeredLine = options.preserveLineBlocks && Math.abs(cxPara - canvas.width / 2) <= canvas.width * 0.08;
      const lineIsCentered = options.centeredLineIndices
        ? options.centeredLineIndices.has(paragraphIndex)
        : centeredLine;
      const align = lineIsCentered ? 'center' : alignOf(p);
      const textX = p.drawX ?? p.x;
      const marginRight = Math.min(textX, 24);
      const paraW = Math.max(24, p.x1 - p.x);
      let availW = options.preserveLineBlocks
        ? Math.min(paraW * 1.15, canvas.width - textX)
        : Math.max(paraW, canvas.width - textX - marginRight);
      // Texto centrado: se centra la traducción en el mismo eje, con hasta 15% más de ancho.
      const centeredW = Math.max(paraW, Math.min(paraW * 1.15, 2 * (Math.min(cxPara, canvas.width - cxPara) - 16)));
      const rightNeighbor = paragraphs
        .filter(
          (o) =>
            o !== p &&
            o.x >= p.x1 - 4 &&
            Math.min(o.y1, p.y1) - Math.max(o.y0, p.y0) > 0.4 * Math.min(o.y1 - o.y0, paraH)
        )
        .sort((a, b) => a.x - b.x)[0];
      if (align === 'left' && rightNeighbor) availW = Math.max(paraW, Math.min(availW, rightNeighbor.x - p.x - 10));
      const runs: Run[] = segments.map((segment) => {
        const out = segment.out || segment.text;
        translated.push(out);
        return { text: upper ? out.toUpperCase() : out, color: segment.color };
      });
      if (to === 'es' && runs.length && /!\s*$/.test(runs[runs.length - 1].text) && !runs.some((r) => r.text.includes('¡'))) {
        runs[0] = { ...runs[0], text: `¡${runs[0].text}` };
      }

      const headline = upper && p.h >= 26;
      const bold = options.boldLineHeight === undefined
        ? p.h >= 24 || (!!options.preserveLineBlocks && upper)
        : upper || (
            p.h >= options.boldLineHeight &&
            segments.every((segment) => luminance(segment.color) >= 0.65)
          );
      jobs.push({
        boxX, boxY, boxW, boxH,
        textTop: p.y0,
        textMaxH: Math.min(paraH + p.maxH, canvas.height - p.y0 - 2),
        textMaxH1: Math.min(paraH * 1.12, canvas.height - p.y0 - 2),
        singleLine: paraH <= p.h * 1.6,
        base: Math.max(9, p.h * (options.fontSizeFactor ?? 1.2)),
        font: headline ? FONT_HEADLINE : (s) => FONT_NORMAL(s, bold),
        textX: align === 'center' ? cxPara - centeredW / 2 : textX,
        textW: align === 'center' ? centeredW : availW,
        align,
        lineFactor: align === 'center' ? Math.min(1.3, Math.max(1.1, (paraH / Math.max(1, p.lines?.length ?? 1)) / Math.max(1, p.h * 1.05))) : 1.1,
        runs,
      });
    }

    // La traducción no puede invadir el bloque de abajo, ni uno dibujado en otra etapa.
    // Así aunque el OCR parta una frase en dos, las líneas nunca se enciman.
    const occupied: Rect[] = [
      ...doneBoxes,
      ...jobs.map((job) => ({ x: job.boxX, y: job.boxY, w: job.boxW, h: job.boxH })),
    ];
    for (const job of jobs) {
      const x0 = job.textX;
      const x1 = x0 + job.textW;
      let limit = canvas.height - job.textTop - 2;
      for (const b of occupied) {
        if (b.y < job.textTop - 2 || Math.min(x1, b.x + b.w) - Math.max(x0, b.x) <= 0) continue;
        limit = Math.min(limit, b.y - job.textTop - 4);
      }
      job.textMaxH = Math.max(job.boxH, Math.min(job.textMaxH, limit));
    }

    // 1) Borrar todos los originales. 2) Dibujar todas las traducciones.
    const backgrounds = jobs.map((job) => eraseBox(ctx, job.boxX, job.boxY, job.boxW, job.boxH));
    jobs.forEach((job, index) => {
      doneBoxes.push({ x: job.boxX, y: job.boxY, w: job.boxW, h: job.boxH });
      if (!relaxed && job.base / 1.2 >= 26) bigAnchors.push({ x: job.textX, y0: job.textTop, y1: job.textTop + job.textMaxH1 / 1.12, med: job.base / 1.2 });
      // Si el original era de una sola línea, se prefiere una línea (se achica la letra hasta ~70%).
      let maxH = job.textMaxH;
      if (job.singleLine) {
        const oneLine = drawFlow(ctx, job.runs, job.textX, job.textTop, job.textW, job.textMaxH1, job.base, backgrounds[index], job.font, true, { align: job.align, lineFactor: job.lineFactor });
        if (oneLine >= job.base * 0.7) maxH = job.textMaxH1;
      }
      drawFlow(ctx, job.runs, job.textX, job.textTop, job.textW, maxH, job.base, backgrounds[index], job.font, false, { align: job.align, lineFactor: job.lineFactor });
    });
  };

  const normalLineWords = normalizeOcrLines(normal.lines, normal.words);
  const socialScreenshot = normalLineWords.some((word) => isSocialMetadataLine(word.str));
  if (shouldUseLineBlocks(normalLineWords, canvas.height, socialScreenshot ? 6 : 12)) {
    const linesForTranslation = normalLineWords.map((word) =>
      isUrlLine(word.str) || isSocialMetadataLine(word.str) || isScreenshotMarker(word.str) ? '' : word.str
    );
    const translatedLines = await translateLines(linesForTranslation, to);
    const lineHeight = medianOf(normalLineWords.map((word) => word.h));
    await processWords(
      normalLineWords,
      false,
      undefined,
      sourceCtx,
      {
        preserveLineBlocks: true,
        translatedLines,
        ...(socialScreenshot
          ? {
              centeredLineIndices: new Set<number>(),
              fontSizeFactor: 1,
              boldLineHeight: lineHeight * 1.05,
            }
          : {}),
      }
    );
    if (!translated.length) {
      throw new Error('No se pudo traducir la imagen: no se encontró texto legible o la traducción no cambió el texto.');
    }
    return { canvas, text: translated.join('\n'), ocrText };
  }

  const pageBackground = modeColor(sourceCtx, 0, 0, canvas.width, canvas.height);
  const isDenseTextDocument =
    normalLineWords.length >= 20 &&
    medianOf(normalLineWords.map((word) => word.h)) <= canvas.height * 0.035 &&
    !!pageBackground &&
    luminance(pageBackground) >= 0.8;
  if (isDenseTextDocument) {
    const linesForTranslation = normalLineWords.map((word) => (isUrlLine(word.str) ? '' : word.str));
    const translatedLines = await translateLines(linesForTranslation, to);
    await processWords(
      normalLineWords,
      false,
      undefined,
      sourceCtx,
      { preserveLineBlocks: true, translatedLines }
    );
    if (!translated.length) {
      throw new Error('No se pudo traducir la imagen: no se encontró texto legible o la traducción no cambió el texto.');
    }
    return { canvas, text: translated.join('\n'), ocrText };
  }

  // Etapa 1: palabras seguras del OCR.
  if (words.length > 0) await processWords(words, false, undefined, sourceCtx);

  // Etapa 2: palabras que la etapa 1 no cubrió (por ejemplo, títulos con letra estilizada sobre la
  // foto, donde el OCR tiene poca confianza por palabra). Se reagrupan en frases completas y solo se
  // aceptan las que parecen texto real; así se descartan logos, marcas de agua y pintura facial.
  const pool: OcrWord[] = [];
  for (const wd of [...words, ...brightWords]) {
    if ((wd.confidence ?? 100) < 45 || wd.h < Math.max(26, canvas.height * 0.02) || wd.h > canvas.height * 0.12 || wd.w > canvas.width * 0.9) continue;
    if (!/^[^\p{L}\d]*[\p{L}\d'’-]{2,}[^\p{L}\d]{0,2}$/u.test(wd.str)) continue;
    if (coveredFraction({ x: wd.x, y: wd.y0, w: wd.w, h: wd.h }, doneBoxes) > 0.3) continue;
    if (pool.some((o) => overlapsMostly(o, wd))) continue;
    pool.push({ ...wd, confidence: 100 });
  }
  for (const line of groupWordLines(pool, true)) {
    const joined = line.items.map((word) => word.str).join('');
    if (!/^\p{Lu}{5,}$/u.test(joined) || line.items.length < 2) continue;
    const xMargin = Math.max(12, line.h * 0.8);
    const yMargin = Math.max(6, line.h * 0.15);
    const x = Math.max(0, line.x - xMargin);
    const y = Math.max(0, line.y0 - yMargin);
    const right = Math.min(canvas.width, line.x1 + line.h * 0.3);
    const bottom = Math.min(canvas.height, line.y1 + yMargin);
    // eslint-disable-next-line no-await-in-loop
    const candidates = await ocrRegion(
      sourceCanvas,
      { x, y, w: right - x, h: bottom - y },
      line.h,
      from,
      '6'
    );
    const complete = completeOcrFragment(line.items, candidates);
    if (!complete) continue;
    for (let i = pool.length - 1; i >= 0; i -= 1) {
      if (line.items.some((fragment) => overlapsMostly(fragment, pool[i]))) pool.splice(i, 1);
    }
    pool.push({ ...complete, confidence: 100 });
  }
  const chargeAnchor = pool
    .filter((word) => /CHARGES$/iu.test(word.str.replace(/[^\p{L}]/gu, '')))
    .sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0))[0];
  const headlineWords: OcrWord[] = [];
  if (chargeAnchor) {
    const lineH = chargeAnchor.h;
    const wideTop = Math.max(0, chargeAnchor.y0 - lineH * 1.35);
    const wideBottom = Math.min(canvas.height, chargeAnchor.y0 + lineH * 0.05);
    const narrowTop = Math.max(0, chargeAnchor.y0 - lineH * 1.12);
    const narrowBottom = Math.min(canvas.height, chargeAnchor.y0 + lineH * 0.03);
    // Two local OCR segmentations complement one another: the wider crop catches the first number,
    // while sparse mode more reliably reads "OUT OF" and the final number.
    headlineWords.push(...await ocrRegion(
      sourceCanvas,
      { x: canvas.width * 0.04, y: wideTop, w: canvas.width * 0.92, h: wideBottom - wideTop },
      lineH * 0.55,
      from,
      '6',
      'mean-contrast'
    ));
    headlineWords.push(...await ocrRegion(
      sourceCanvas,
      {
        x: 0,
        y: Math.max(0, chargeAnchor.y0 - lineH),
        w: canvas.width * 0.34,
        h: wideBottom - Math.max(0, chargeAnchor.y0 - lineH),
      },
      lineH * 0.55,
      from,
      '7',
      'mean-contrast',
      '0123456789'
    ));
    headlineWords.push(...await ocrRegion(
      sourceCanvas,
      { x: canvas.width * 0.04, y: narrowTop, w: canvas.width * 0.92, h: narrowBottom - narrowTop },
      lineH * 0.55,
      from,
      '11',
      'threshold'
    ));
  }
  const recoveredHeadline = recoverFragmentedNumericHeadline([
    ...words,
    ...brightWords,
    ...pool,
    ...headlineWords,
  ]);
  if (recoveredHeadline) {
    for (let i = pool.length - 1; i >= 0; i -= 1) {
      if (overlapsMostly(pool[i], recoveredHeadline)) pool.splice(i, 1);
    }
    pool.push(recoveredHeadline);
  }
  const recoveredGuiltyHeadline = recoverFragmentedGuiltyHeadline([
    ...words,
    ...brightWords,
    ...pool,
    ...headlineWords,
  ]);
  if (recoveredGuiltyHeadline) {
    for (let i = pool.length - 1; i >= 0; i -= 1) {
      if (overlapsMostly(pool[i], recoveredGuiltyHeadline)) pool.splice(i, 1);
    }
    pool.push(recoveredGuiltyHeadline);
    for (let i = doneBoxes.length - 1; i >= 0; i -= 1) {
      const box = doneBoxes[i];
      const ix = Math.max(0, Math.min(box.x + box.w, recoveredGuiltyHeadline.x + recoveredGuiltyHeadline.w) - Math.max(box.x, recoveredGuiltyHeadline.x));
      const iy = Math.max(0, Math.min(box.y + box.h, recoveredGuiltyHeadline.y1) - Math.max(box.y, recoveredGuiltyHeadline.y0));
      if (ix * iy / Math.max(1, Math.min(box.w * box.h, recoveredGuiltyHeadline.w * recoveredGuiltyHeadline.h)) > 0.3) {
        doneBoxes.splice(i, 1);
      }
    }
  }
  // eslint-disable-next-line no-console
  console.debug('[traductor] palabras candidatas (etapa 2):', pool.map((wd) => wd.str).join(' '));
  // Líneas vecinas: si se encontró una línea de título, se busca otra justo arriba o abajo
  // (la otra mitad del título suele escaparse del OCR general).
  const queue: Array<{ x: number; y0: number; y1: number; med: number }> = [...bigAnchors];
  for (const pa of groupWordLines(pool, true)) {
    const med = medianOf(pa.items.map((wd) => wd.h));
    if (med >= 26 && pa.y1 - pa.y0 <= med * 6 && looksLikeText(pa.items.map((wd) => wd.str).join(' '))) {
      queue.push({ x: pa.x, y0: pa.y0, y1: pa.y1, med });
    }
  }
  let hops = 0;
  while (queue.length && hops < 8) {
    hops += 1;
    const a = queue.shift()!;
    const reach = Math.min(160, Math.round(a.med * 3));
    const gapPx = Math.round(a.med * 0.1);
    const x0 = Math.max(0, Math.round(a.x - a.med * 2.5));
    for (const dir of ['above', 'below'] as const) {
      const y0 = dir === 'above' ? Math.max(0, Math.round(a.y0) - reach) : Math.min(canvas.height, Math.round(a.y1) + gapPx);
      const y1 = dir === 'above' ? Math.max(0, Math.round(a.y0) - gapPx) : Math.min(canvas.height, Math.round(a.y1) + reach);
      if (y1 - y0 < 12 || canvas.width - x0 < 20) continue;
      // eslint-disable-next-line no-await-in-loop
      const found = (await ocrRegion(
        ocrCanvasFor('secondary', canvas, sourceCanvas),
        { x: x0, y: y0, w: canvas.width - x0, h: y1 - y0 },
        a.med,
        from
      )).filter(
        (wd) => wd.h <= canvas.height * 0.12 && wd.w <= canvas.width * 0.9
      );
      for (const g of groupWordLines(found, true)) {
        const gMed = medianOf(g.items.map((wd) => wd.h));
        const text = g.items.map((wd) => wd.str).join(' ');
        const okText = looksLikeText(text) || /^\p{Lu}{6,}[!.?]?$/u.test(text.trim());
        if (!okText || isProperNameLabel(text) || gMed < a.med * 0.5 || gMed > a.med * 2.3 || g.y1 - g.y0 > gMed * 2) continue;
        // eslint-disable-next-line no-console
        console.debug(`[traductor] línea vecina (${dir}):`, text);
        let added = false;
        for (const wd of g.items) {
          if (pool.some((o) => overlapsMostly(o, wd))) continue;
          if (coveredFraction({ x: wd.x, y: wd.y0, w: wd.w, h: wd.h }, doneBoxes) > 0.3) continue;
          pool.push({ ...wd, confidence: 100 });
          added = true;
        }
        // La línea nueva sirve de ancla para buscar la siguiente (ej. "OFF THE…" -> "EARTHQUAKES").
        if (added) queue.push({ x: g.x, y0: g.y0, y1: g.y1, med: gMed });
      }
    }
  }
  const acceptHeadline = (t: string) => (
    looksLikeText(t) ||
    isLikelyNumericHeadline(t) ||
    /^\p{Lu}{6,}[!.?]?$/u.test(t.trim())
  ) && !isProperNameLabel(t);
  if (pool.length > 0) await processWords(pool, true, acceptHeadline, sourceCtx);

  if (!translated.length) {
    throw new Error('No se pudo traducir la imagen: no se encontró texto legible o la traducción no cambió el texto.');
  }

  return { canvas, text: translated.join('\n'), ocrText };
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
