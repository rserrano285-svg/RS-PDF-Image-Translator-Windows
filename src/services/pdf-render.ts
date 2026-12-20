import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import { ocrImage } from './ocr';

// El worker se sirve desde public/ (CRA lo copia al build/dev server).
GlobalWorkerOptions.workerSrc = new URL(`${process.env.PUBLIC_URL || '/'}pdf.worker.min.mjs`, window.location.href).href;

export interface PdfEraseRect {
  /** Coordenadas en puntos desde la esquina superior izquierda de la página visible. */
  x: number;
  yTop: number;
  width: number;
  height: number;
}

export interface PdfTextBlock {
  /** Texto completo del párrafo/bloque (varias líneas agrupadas para traducir con contexto). */
  str: string;
  /** Coordenada X inicial del bloque en puntos (espacio visible de la página). */
  x: number;
  /** Borde superior del bloque en puntos desde arriba. */
  yTop: number;
  /** Ancho original del bloque. */
  width: number;
  /** Ancho máximo disponible antes de invadir otro elemento o margen. */
  maxWidth: number;
  /** Altura original del bloque. */
  height: number;
  /** Altura máxima disponible hacia abajo sin encimar el siguiente bloque. */
  maxHeight: number;
  /** Tamaño aproximado de fuente en puntos. */
  fontSize: number;
  /** Número de líneas originales (para calcular interlineado natural). */
  lineCount: number;
  /** Rectángulos exactos de cada línea original para tapar sin afectar gráficos vecinos. */
  eraseRects: PdfEraseRect[];
  /** Color de fondo muestreado bajo el texto (hex). */
  background: string;
  /** Color del texto original (hex). */
  color: string;
  /** Estilo detectado del texto original. */
  bold: boolean;
  italic: boolean;
  serif: boolean;
  mono: boolean;
  align: 'left' | 'center';
  /** Verdadero si el bloque proviene de OCR (PDF escaneado). */
  fromOcr?: boolean;
}

export interface ExtractedPdfPage {
  /** Índice basado en 0 de la página dentro del PDF original. */
  pageIndex: number;
  pageWidth: number;
  pageHeight: number;
  /** Verdadero si la página no tenía capa de texto y se aplicó OCR. */
  isScanned: boolean;
  blocks: PdfTextBlock[];
}

export interface RenderedPagePreview {
  pageIndex: number;
  image: string;
}

interface RawItem {
  str: string;
  x: number;
  yBaseline: number;
  width: number;
  fontSize: number;
  left: number;
  top: number;
  bold: boolean;
  italic: boolean;
  serif: boolean;
  mono: boolean;
}

interface TextLine {
  str: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
  baseline: number;
  fontSize: number;
  background: string;
  color: string;
  bold: boolean;
  italic: boolean;
  serif: boolean;
  mono: boolean;
  maxWidth: number;
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

const LIST_ITEM_RE = /^(?:[-•●▪◦*►–—]|\d{1,3}[.)]|[a-zA-Z][.)])\s+/;

function toHex(r: number, g: number, b: number): string {
  const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

function parseHex(hex: string): Rgb {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return { r: 255, g: 255, b: 255 };
  const v = parseInt(m[1], 16);
  return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
}

function colorDistance(a: Rgb, b: Rgb): number {
  return Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b);
}

function readPixels(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  canvasWidth: number,
  canvasHeight: number
): { data: Uint8ClampedArray; w: number; h: number } | null {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(canvasWidth, Math.ceil(x + width));
  const y1 = Math.min(canvasHeight, Math.ceil(y + height));
  if (x1 <= x0 || y1 <= y0) return null;
  try {
    return { data: ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data, w: x1 - x0, h: y1 - y0 };
  } catch {
    return null;
  }
}

function sampleBackground(
  ctx: CanvasRenderingContext2D,
  left: number,
  top: number,
  width: number,
  height: number,
  canvasWidth: number,
  canvasHeight: number
): string {
  const margin = 3;
  const pixels = readPixels(ctx, left - margin, top - margin, width + margin * 2, height + margin * 2, canvasWidth, canvasHeight);
  if (!pixels) return '#ffffff';

  const samples: Rgb[] = [];
  const stepX = Math.max(1, Math.floor(pixels.w / 24));
  const stepY = Math.max(1, Math.floor(pixels.h / 10));
  for (let x = 0; x < pixels.w; x += stepX) {
    for (const y of [0, pixels.h - 1]) {
      const i = (y * pixels.w + x) * 4;
      if (pixels.data[i + 3] > 200) {
        samples.push({ r: pixels.data[i], g: pixels.data[i + 1], b: pixels.data[i + 2] });
      }
    }
  }
  for (let y = 0; y < pixels.h; y += stepY) {
    for (const x of [0, pixels.w - 1]) {
      const i = (y * pixels.w + x) * 4;
      if (pixels.data[i + 3] > 200) {
        samples.push({ r: pixels.data[i], g: pixels.data[i + 1], b: pixels.data[i + 2] });
      }
    }
  }
  if (!samples.length) return '#ffffff';

  const median = (key: 'r' | 'g' | 'b') => {
    const values = samples.map((s) => s[key]).sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)];
  };
  return toHex(median('r'), median('g'), median('b'));
}

function sampleTextColor(
  ctx: CanvasRenderingContext2D,
  left: number,
  top: number,
  width: number,
  height: number,
  background: Rgb,
  canvasWidth: number,
  canvasHeight: number
): string {
  const bgLum = (0.2126 * background.r + 0.7152 * background.g + 0.0722 * background.b) / 255;
  const fallback = bgLum < 0.5 ? '#ffffff' : '#111111';
  const pixels = readPixels(ctx, left, top, width, height, canvasWidth, canvasHeight);
  if (!pixels) return fallback;

  const buckets = new Map<string, { count: number; r: number; g: number; b: number; dist: number }>();
  const stepX = Math.max(1, Math.floor(pixels.w / 100));
  const stepY = Math.max(1, Math.floor(pixels.h / 20));
  let total = 0;
  for (let y = 0; y < pixels.h; y += stepY) {
    for (let x = 0; x < pixels.w; x += stepX) {
      const i = (y * pixels.w + x) * 4;
      if (pixels.data[i + 3] < 200) continue;
      total += 1;
      const c = { r: pixels.data[i], g: pixels.data[i + 1], b: pixels.data[i + 2] };
      const dist = colorDistance(c, background);
      if (dist < 100) continue;
      const key = `${c.r >> 4}-${c.g >> 4}-${c.b >> 4}`;
      const bucket = buckets.get(key) ?? { count: 0, r: 0, g: 0, b: 0, dist };
      bucket.count += 1;
      bucket.r += c.r;
      bucket.g += c.g;
      bucket.b += c.b;
      buckets.set(key, bucket);
    }
  }
  if (!total) return fallback;
  // Ponderamos frecuencia y contraste real para evitar seleccionar píxeles de antialiasing.
  const best = Array.from(buckets.values()).sort(
    (a, b) => b.count * Math.sqrt(b.dist) - a.count * Math.sqrt(a.dist)
  )[0];
  if (!best || best.count / total < 0.02) return fallback;
  return toHex(best.r / best.count, best.g / best.count, best.b / best.count);
}

function isUniformArea(
  ctx: CanvasRenderingContext2D,
  left: number,
  top: number,
  width: number,
  height: number,
  background: Rgb,
  canvasWidth: number,
  canvasHeight: number
): boolean {
  if (width < 4) return true;
  const pixels = readPixels(ctx, left, top, width, height, canvasWidth, canvasHeight);
  if (!pixels) return false;
  const stepX = Math.max(2, Math.floor(pixels.w / 60));
  const stepY = Math.max(2, Math.floor(pixels.h / 8));
  let total = 0;
  let different = 0;
  for (let y = 0; y < pixels.h; y += stepY) {
    for (let x = 0; x < pixels.w; x += stepX) {
      const i = (y * pixels.w + x) * 4;
      if (pixels.data[i + 3] < 200) continue;
      total += 1;
      const c = { r: pixels.data[i], g: pixels.data[i + 1], b: pixels.data[i + 2] };
      if (colorDistance(c, background) > 40) different += 1;
    }
  }
  return total === 0 || different / total < 0.015;
}

function detectFontStyle(fontName: string, styles?: Record<string, { fontFamily?: string }>): {
  bold: boolean;
  italic: boolean;
  serif: boolean;
  mono: boolean;
} {
  const family = styles?.[fontName]?.fontFamily ?? '';
  const desc = `${fontName} ${family}`.toLowerCase();
  return {
    bold: /\b(bold|black|heavy|semibold|demibold|extrabold|bd)\b|[-_]b\b|bold/i.test(desc),
    italic: /italic|oblique|[-_]i\b/i.test(desc),
    serif: /serif|times|georgia|garamond|cambria|palatino|baskerville|minion/i.test(desc) && !/sans/i.test(desc),
    mono: /mono|courier|consolas|menlo/i.test(desc),
  };
}

/** Agrupa fragmentos de pdf.js en líneas completas respetando columnas. */
function groupIntoLines(raw: RawItem[]): RawItem[][] {
  const sorted = [...raw].sort((a, b) => a.top - b.top || a.left - b.left);
  const clusters: { baseline: number; fontSize: number; items: RawItem[] }[] = [];

  for (const item of sorted) {
    let best: (typeof clusters)[number] | null = null;
    let bestDiff = Number.POSITIVE_INFINITY;
    for (const cluster of clusters) {
      const diff = Math.abs(cluster.baseline - item.yBaseline);
      const tolerance = Math.max(1.8, Math.max(cluster.fontSize, item.fontSize) * 0.35);
      if (diff <= tolerance && diff < bestDiff) {
        best = cluster;
        bestDiff = diff;
      }
    }
    if (best) {
      best.items.push(item);
      best.fontSize = Math.max(best.fontSize, item.fontSize);
    } else {
      clusters.push({ baseline: item.yBaseline, fontSize: item.fontSize, items: [item] });
    }
  }

  const lines: RawItem[][] = [];
  for (const cluster of clusters) {
    const items = [...cluster.items].sort((a, b) => a.left - b.left);
    let run: RawItem[] = [];
    for (const item of items) {
      if (!run.length) {
        run = [item];
        continue;
      }
      const last = run[run.length - 1];
      const gap = item.left - (last.left + last.width);
      const refSize = Math.max(last.fontSize, item.fontSize);
      const maxGap = Math.max(12, refSize * 1.9);
      const overlapTolerance = Math.max(4, refSize * 0.8);
      if (gap <= maxGap && gap > -overlapTolerance) {
        run.push(item);
      } else {
        lines.push(run);
        run = [item];
      }
    }
    if (run.length) lines.push(run);
  }
  return lines;
}

/**
 * Agrupa líneas contiguas en párrafos reales para que el traductor tenga contexto
 * completo de la oración (sin partir frases a mitad de renglón).
 */
export function groupLinesIntoParagraphs(lines: TextLine[], pageWidth: number, pageHeight: number): PdfTextBlock[] {
  const sorted = [...lines].sort((a, b) => a.top - b.top || a.left - b.left);
  const groups: TextLine[][] = [];

  for (const line of sorted) {
    const isBullet = LIST_ITEM_RE.test(line.str.trim());
    let target: TextLine[] | null = null;

    if (!isBullet) {
      for (let i = groups.length - 1; i >= 0 && i >= groups.length - 6; i -= 1) {
        const g = groups[i];
        const prev = g[g.length - 1];
        const lineH = Math.max(prev.fontSize, line.fontSize);
        const verticalGap = line.top - prev.bottom;

        // Misma columna / alineación (izquierda o centrada).
        const prevCenter = (prev.left + prev.right) / 2;
        const currCenter = (line.left + line.right) / 2;
        const leftAligned = Math.abs(line.left - g[0].left) <= Math.max(12, lineH * 1.1);
        const centered = Math.abs(currCenter - prevCenter) <= Math.max(14, lineH * 1.2);
        if (!leftAligned && !centered) continue;

        // No unir si están muy lejos verticalmente o se traslapan raro.
        if (verticalGap < -lineH * 0.45 || verticalGap > lineH * 1.1) continue;

        // Mismo tamaño de letra y estilo visual.
        const sizeRatio = Math.max(prev.fontSize, line.fontSize) / Math.max(1, Math.min(prev.fontSize, line.fontSize));
        if (sizeRatio > 1.2) continue;
        if (prev.bold !== line.bold) continue;
        if (colorDistance(parseHex(prev.color), parseHex(line.color)) > 65) continue;
        if (colorDistance(parseHex(prev.background), parseHex(line.background)) > 45) continue;

        // Si el renglón anterior termina con punto/signo y es mucho más corto que el ancho del bloque, probablemente acabó párrafo.
        const groupWidth = Math.max(...g.map((l) => l.right - l.left));
        const prevWidth = prev.right - prev.left;
        if (/[.!?…]["'”’]?$/.test(prev.str.trim()) && prevWidth < groupWidth * 0.72) continue;

        // No unir un encabezado corto con texto normal distinto ni otra viñeta.
        if (g.length === 1 && LIST_ITEM_RE.test(prev.str.trim()) && line.left <= prev.left + lineH * 0.3) continue;

        target = g;
        break;
      }
    }

    if (target) target.push(line);
    else groups.push([line]);
  }

  const blocks: PdfTextBlock[] = groups.map((g) => {
    const left = Math.min(...g.map((l) => l.left));
    const right = Math.max(...g.map((l) => l.right));
    const top = Math.min(...g.map((l) => l.top));
    const bottom = Math.max(...g.map((l) => l.bottom));
    const fontSize = g.reduce((acc, l) => acc + l.fontSize, 0) / g.length;
    const width = Math.max(1, right - left);
    const maxWidth = Math.max(width, Math.min(...g.map((l) => l.left + l.maxWidth)) - left);
    const first = g[0];

    // Une guiones de corte de palabra al final de línea ("inter- nacional" -> "internacional").
    let combined = '';
    for (let i = 0; i < g.length; i += 1) {
      const part = g[i].str.trim();
      if (!part) continue;
      if (i > 0 && /[\p{L}]-\s*$/u.test(combined) && /^\p{Ll}/u.test(part)) {
        combined = combined.replace(/-\s*$/, '') + part;
      } else {
        combined = combined ? `${combined} ${part}` : part;
      }
    }

    const leftSpread = Math.max(...g.map((l) => l.left)) - Math.min(...g.map((l) => l.left));
    const centers = g.map((l) => (l.left + l.right) / 2);
    const centerSpread = Math.max(...centers) - Math.min(...centers);
    const align: 'left' | 'center' = g.length >= 2 && leftSpread > width * 0.08 && centerSpread < width * 0.05 ? 'center' : 'left';

    return {
      str: combined,
      x: left,
      yTop: top,
      width,
      maxWidth,
      height: Math.max(fontSize, bottom - top),
      maxHeight: Math.max(fontSize * 1.4, bottom - top),
      fontSize,
      lineCount: g.length,
      eraseRects: g.map((l) => ({
        x: Math.max(0, l.left - 1),
        yTop: Math.max(0, l.top - 1),
        width: l.right - l.left + 2,
        height: l.bottom - l.top + 2,
      })),
      background: first.background,
      color: first.color,
      bold: first.bold,
      italic: first.italic,
      serif: first.serif,
      mono: first.mono,
      align,
    };
  });

  // Espacio libre hacia abajo para que el texto traducido (más largo en español) no pise el siguiente bloque.
  for (const b of blocks) {
    const below = blocks
      .filter((other) => other !== b && other.yTop >= b.yTop + b.height - 2 && Math.min(other.x + other.maxWidth, b.x + b.maxWidth) - Math.max(other.x, b.x) > 0)
      .sort((a, c) => a.yTop - c.yTop)[0];
    const bottomLimit = below ? below.yTop - 2 : pageHeight - 8;
    b.maxHeight = Math.max(b.height, Math.min(bottomLimit - b.yTop, b.height * 1.85 + 8));
  }

  // Limitar ancho al borde de la página.
  for (const b of blocks) {
    b.maxWidth = Math.max(b.width, Math.min(b.maxWidth, pageWidth - b.x - 6));
  }

  return blocks;
}

/**
 * Extrae la estructura textual (párrafos vectoriales) de cada página del PDF
 * SIN guardar las páginas completas como imágenes PNG. Si una página es escaneada
 * (sin capa de texto), aplica OCR local con el worker reutilizable de Tesseract.
 */
export async function extractPdfPages(
  data: ArrayBuffer,
  options: {
    limit?: number;
    sourceLang?: string;
    onProgress?: (page: number, total: number, isScanned: boolean) => void;
  } = {}
): Promise<{ pages: ExtractedPdfPage[]; totalPages: number }> {
  // Copia defensiva porque pdf.js puede transferir el ArrayBuffer al worker.
  const copy = data.slice(0);
  const loadingTask = getDocument({ data: copy });
  const doc = await loadingTask.promise;
  const totalPages = doc.numPages;
  const limit = Math.min(totalPages, options.limit ?? Infinity);

  try {
    const pages: ExtractedPdfPage[] = [];

    for (let n = 1; n <= limit; n += 1) {
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const styles = (content as { styles?: Record<string, { fontFamily?: string }> }).styles;

      // Renderizamos temporalmente a escala moderada solo para muestrear colores de fondo y texto.
      const maxSide = Math.max(viewport.width, viewport.height);
      const scale = Math.max(0.8, Math.min(1.5, 1600 / Math.max(1, maxSide)));
      const renderViewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(renderViewport.width));
      canvas.height = Math.max(1, Math.floor(renderViewport.height));
      const ctx = canvas.getContext('2d');
      if (ctx) {
        await page.render({ canvas, canvasContext: ctx, viewport: renderViewport }).promise;
      }

      const raw: RawItem[] = [];
      for (const item of content.items) {
        if (!('str' in item) || typeof item.str !== 'string') continue;
        const str = item.str.replace(/\s+/g, ' ').trim();
        if (!str) continue;

        const [a, b, c, d, tx, ty] = item.transform;
        // Omitimos texto rotado fuertemente (ej. etiquetas verticales de ejes en gráficas).
        const angle = Math.abs(Math.atan2(b, a));
        if (angle > 0.15 && Math.abs(angle - Math.PI) > 0.15) continue;

        const scaleY = Math.hypot(c, d);
        const fontSize = Math.max(5, scaleY > 0.5 ? scaleY : item.height || 10);
        const [vx, vy] = viewport.convertToViewportPoint(tx, ty);
        const width = Math.max(1, item.width);

        // Descartar duplicados exactos (trazo + relleno de un mismo texto).
        const duplicate = raw.some(
          (r) =>
            r.str === str &&
            Math.abs(r.x - vx) < 2 &&
            Math.abs(r.yBaseline - vy) < 2 &&
            Math.abs(r.width - width) < 2
        );
        if (duplicate) continue;

        const fontInfo = detectFontStyle(item.fontName || '', styles);
        raw.push({
          str,
          x: vx,
          yBaseline: vy,
          width,
          fontSize,
          left: vx,
          top: vy - fontSize * 0.9,
          ...fontInfo,
        });
      }

      // Detección de PDF escaneado (sin capa de texto).
      const isScanned = raw.filter((r) => /\p{L}/u.test(r.str)).length === 0;
      let blocks: PdfTextBlock[] = [];

      if (isScanned && ctx) {
        options.onProgress?.(n, limit, true);
        const ocr = await ocrImage(canvas, { source: options.sourceLang ?? 'auto' });
        const ocrLines: TextLine[] = [];
        for (const line of ocr.lines) {
          const text = line.str.replace(/\s+/g, ' ').trim();
          if (!/\p{L}/u.test(text) || text.length < 2) continue;
          const left = line.x / scale;
          const top = line.y / scale;
          const width = line.w / scale;
          const height = Math.max(6, line.h / scale);
          const background = sampleBackground(ctx, line.x, line.y, line.w, line.h, canvas.width, canvas.height);
          const color = sampleTextColor(ctx, line.x, line.y, line.w, line.h, parseHex(background), canvas.width, canvas.height);
          ocrLines.push({
            str: text,
            left,
            right: left + width,
            top,
            bottom: top + height,
            baseline: top + height * 0.85,
            fontSize: height * 0.9,
            background,
            color,
            bold: false,
            italic: false,
            serif: false,
            mono: false,
            maxWidth: Math.min(viewport.width - left - 6, width * 1.15),
          });
        }
        blocks = groupLinesIntoParagraphs(ocrLines, viewport.width, viewport.height);
        blocks.forEach((bl) => {
          bl.fromOcr = true;
        });
      } else {
        options.onProgress?.(n, limit, false);
        const textLines: TextLine[] = [];
        for (const line of groupIntoLines(raw)) {
          const str = line.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim();
          if (!/\p{L}/u.test(str)) continue;

          const fontSize = line.reduce((acc, i) => acc + i.fontSize, 0) / line.length;
          const left = Math.min(...line.map((i) => i.left));
          const right = Math.max(...line.map((i) => i.left + i.width));
          const top = Math.min(...line.map((i) => i.top));
          const bottom = Math.max(...line.map((i) => i.yBaseline + i.fontSize * 0.22));
          const baseline = Math.max(...line.map((i) => i.yBaseline));
          const lineH = bottom - top;

          const background = ctx
            ? sampleBackground(ctx, left * scale, top * scale, (right - left) * scale, lineH * scale, canvas.width, canvas.height)
            : '#ffffff';
          const bgRgb = parseHex(background);
          const color = ctx
            ? sampleTextColor(ctx, left * scale, top * scale, (right - left) * scale, lineH * scale, bgRgb, canvas.width, canvas.height)
            : '#111111';

          // Espacio libre a la derecha hasta el siguiente texto de la misma franja.
          const bandTop = top - fontSize * 0.3;
          const bandBottom = bottom + fontSize * 0.3;
          const obstacles = raw.filter(
            (item) => item.left >= right - 1 && item.top < bandBottom && item.top + item.fontSize * 1.2 > bandTop
          );
          const nextLeft = obstacles.length ? Math.min(...obstacles.map((item) => item.left)) : viewport.width - 10;
          let maxWidth = Math.max(right - left, nextLeft - left - 4);
          if (maxWidth > right - left + 4 && ctx) {
            const free = maxWidth - (right - left) - 2;
            const uniform = isUniformArea(ctx, (right + 2) * scale, top * scale, free * scale, lineH * scale, bgRgb, canvas.width, canvas.height);
            if (!uniform) maxWidth = (right - left) * 1.05;
          }

          const boldVotes = line.filter((i) => i.bold).length;
          const italicVotes = line.filter((i) => i.italic).length;
          const serifVotes = line.filter((i) => i.serif).length;
          const monoVotes = line.filter((i) => i.mono).length;

          textLines.push({
            str,
            left,
            right,
            top,
            bottom,
            baseline,
            fontSize,
            background,
            color,
            bold: boldVotes > line.length / 2,
            italic: italicVotes > line.length / 2,
            serif: serifVotes > line.length / 2,
            mono: monoVotes > line.length / 2,
            maxWidth,
          });
        }
        blocks = groupLinesIntoParagraphs(textLines, viewport.width, viewport.height);
      }

      // Liberamos la memoria del canvas temporal inmediatamente.
      canvas.width = 0;
      canvas.height = 0;

      pages.push({
        pageIndex: n - 1,
        pageWidth: viewport.width,
        pageHeight: viewport.height,
        isScanned,
        blocks,
      });
    }

    return { pages, totalPages };
  } finally {
    await loadingTask.destroy();
  }
}

/** Renderiza miniaturas PNG únicamente para la vista previa de las primeras páginas. */
export async function renderPdfPreviewImages(data: ArrayBuffer, limit = 5): Promise<RenderedPagePreview[]> {
  const copy = data.slice(0);
  const loadingTask = getDocument({ data: copy });
  const doc = await loadingTask.promise;
  try {
    const out: RenderedPagePreview[] = [];
    for (let n = 1; n <= Math.min(doc.numPages, limit); n += 1) {
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: 1 });
      const maxSide = Math.max(viewport.width, viewport.height);
      const scale = Math.max(0.6, Math.min(1.4, 1100 / Math.max(1, maxSide)));
      const rv = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(rv.width));
      canvas.height = Math.max(1, Math.floor(rv.height));
      const ctx = canvas.getContext('2d');
      if (ctx) {
        await page.render({ canvas, canvasContext: ctx, viewport: rv }).promise;
      }
      out.push({ pageIndex: n - 1, image: canvas.toDataURL('image/jpeg', 0.85) });
      canvas.width = 0;
      canvas.height = 0;
    }
    return out;
  } finally {
    await loadingTask.destroy();
  }
}
